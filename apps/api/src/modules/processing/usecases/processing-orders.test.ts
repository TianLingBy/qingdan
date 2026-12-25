import {
  AppError,
  type ProcessingOrder,
  type ProcessingOrderDetail,
  type ScopeMatrix,
} from '@qingdan/contracts';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Principal } from '../../../platform/auth/principal.js';
import { withTenant } from '../../../platform/auth/tenant-context.js';
import { DEMO_IDS, seed } from '../../../platform/db/seed.js';
import { createTestDatabase, type TestDatabase } from '../../../testing/pglite.js';
import {
  cancelProcessingOrder,
  completeProcessingOrder,
  createProcessingOrder,
  getProcessingOrder,
  listProcessingOrders,
  receiveProcessingOrder,
  revokeProcessingOrderShip,
  shipProcessingOrder,
  updateProcessingOrder,
} from './processing-orders.js';
import { registerServices } from '../../../platform/services/registry.js';
import { inventoryServices } from '../../inventory/services/ports.js';
import {
  createTransitBatch,
  receiveTransit,
} from '../../inventory/services/stock-flow.js';

/**
 * 加工单 B 用例 / 数据访问（D15 / D16 / D21 / D39 / D51 / D52 / D54）。
 *
 * 直接调用用例，用最小 request/reply 替身喂入认证层已算好的 Principal；
 * 数据库用 PGlite + 全量迁移 + seed 演示租户。
 */

const PROCESSOR_ID = '01900000-0000-7000-8000-000000001101';
const PROCESSOR_2_ID = '01900000-0000-7000-8000-000000001102';
const PROCESSOR_3_ID = '01900000-0000-7000-8000-000000001104';
const PRODUCT_ID = '01900000-0000-7000-8000-000000001111';
const PRODUCT_2_ID = '01900000-0000-7000-8000-000000001112';
const BATCH_ID = '01900000-0000-7000-8000-000000001121';
const BATCH_2_ID = '01900000-0000-7000-8000-000000001122';
const OTHER_COMPANY_ID = '01900000-0000-7000-8000-000000001103';
const FLOW_ID = '01900000-0000-7000-8000-000000001131';

const FULL_SCOPE: ScopeMatrix = [
  { domain: 'processing', actions: ['read', 'read_all', 'create', 'update', 'ship', 'delete', 'approve', 'view_price'] },
];
const READ_ONLY_SCOPE: ScopeMatrix = [{ domain: 'processing', actions: ['read'] }];
const UPDATE_ONLY_SCOPE: ScopeMatrix = [
  { domain: 'processing', actions: ['read', 'create', 'update'] },
];

const FEE = {
  feeName: '加工费',
  qty: '1',
  unitPrice: '100',
  amount: '100',
  remark: null,
};

interface FakeRequestInput {
  readonly principal: Principal;
  readonly params?: Record<string, unknown>;
  readonly query?: Record<string, unknown>;
  readonly body?: unknown;
  readonly headers?: Record<string, string>;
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
  state: { statusCode: number; headers: Record<string, string> };
} {
  const state = { statusCode: 200, headers: {} as Record<string, string> };
  const reply = {
    status(code: number) {
      state.statusCode = code;
      return reply;
    },
    header(name: string, value: string) {
      state.headers[name] = value;
      return reply;
    },
    send() {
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
    credentialId: 'session-test',
    companyIds: [DEMO_IDS.companyId],
    scope: FULL_SCOPE,
    source: 'web',
    credentialType: 'session',
    sessionRenewed: false,
    ...overrides,
  };
}

function aiPrincipal(overrides: Partial<Principal> = {}): Principal {
  return principal({
    actorType: 'ai',
    credentialId: 'token-test',
    ...overrides,
  });
}

async function expectAppError(promise: Promise<unknown>, code: string): Promise<void> {
  await expect(promise).rejects.toBeInstanceOf(AppError);
  await expect(promise).rejects.toMatchObject({ code });
}

describe('processing 加工单用例（PGlite + seed 演示租户）', () => {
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
    overrides: Partial<Principal> = {},
    parts: Partial<FakeRequestInput> = {},
  ) {
    const { reply, state } = makeReply();
    return {
      ctx: {
        database: test.database,
        request: makeRequest({ principal: principal(overrides), ...parts }),
        reply,
      },
      state,
    };
  }

  async function createOne(
    input: Record<string, unknown> = {},
    overrides: Partial<Principal> = {},
  ): Promise<ProcessingOrder> {
    const { ctx, state } = writeCtx(overrides, {
      body: {
        companyId: DEMO_IDS.companyId,
        processorId: PROCESSOR_ID,
        outputProductId: PRODUCT_ID,
        handlerId: DEMO_IDS.ownerEmployeeId,
        materialBatchIds: [{ batchId: BATCH_ID, qty: '100.000000' }],
        inputQty: '100',
        auxMaterials: '纸箱',
        fees: [FEE],
        attributionDoc: null,
        lossQty: null,
        ...input,
      },
    });
    const created = await createProcessingOrder(ctx);
    expect(state.statusCode).toBe(201);
    return created;
  }

  async function ship(
    id: string,
    body: Record<string, unknown>,
    version = 1,
  ): Promise<ProcessingOrder> {
    const { ctx } = writeCtx({}, {
      params: { id },
      headers: { 'if-match': `"${version}"` },
      body,
    });
    return shipProcessingOrder(ctx);
  }

  async function receive(id: string, version = 2): Promise<ProcessingOrder> {
    const { ctx } = writeCtx({}, {
      params: { id },
      headers: { 'if-match': `"${version}"` },
    });
    return receiveProcessingOrder(ctx);
  }

  async function revoke(
    id: string,
    version = 2,
    reason: string | null = '仓库临时取消',
  ): Promise<ProcessingOrder> {
    const { ctx } = writeCtx({}, {
      params: { id },
      headers: { 'if-match': `"${version}"` },
      auditReason: reason,
    });
    return revokeProcessingOrderShip(ctx);
  }

  async function positiveHoldings(batchId = BATCH_ID) {
    return (
      await test.database.query<{ processor_id: string; qty: string }>(
        `SELECT processor_id::text AS processor_id, trim_scale(qty) AS qty
           FROM inventory_batch_processor_holding
          WHERE batch_id = $1::uuid AND qty > 0::amount
          ORDER BY processor_id`,
        [batchId],
      )
    ).rows;
  }

  async function batchSnapshot(batchId = BATCH_ID) {
    return (
      await test.database.query<{
        inbound_qty: string;
        in_transit_qty: string;
        outbound_transit_qty: string;
        pending_execution_qty: string;
        available_qty: string;
        held_by_processor_id: string | null;
      }>(
        `SELECT trim_scale(inbound_qty) AS inbound_qty,
                trim_scale(in_transit_qty) AS in_transit_qty,
                trim_scale(outbound_transit_qty) AS outbound_transit_qty,
                trim_scale(pending_execution_qty) AS pending_execution_qty,
                trim_scale(available_qty) AS available_qty,
                held_by_processor_id::text AS held_by_processor_id
           FROM inventory_batch WHERE id = $1::uuid`,
        [batchId],
      )
    ).rows[0];
  }

  async function createDirectPurchaseBatch(
    qty = '100',
    processorId = PROCESSOR_ID,
  ): Promise<{ batchId: string; sourceDocId: string; batchNo: string }> {
    const sourceDocId = randomUUID();
    const created = await withTenant(test.database, DEMO_IDS.tenantId, (tx) =>
      createTransitBatch(tx, {
        tenantId: DEMO_IDS.tenantId,
        companyId: DEMO_IDS.companyId,
        productId: PRODUCT_ID,
        qty,
        lockedUnitCost: '10',
        custodianId: DEMO_IDS.ownerEmployeeId,
        sourceDocType: 'A',
        sourceDocId,
        handledBy: DEMO_IDS.warehouseEmployeeId,
        heldByProcessorId: processorId,
      }),
    );
    await withTenant(test.database, DEMO_IDS.tenantId, (tx) =>
      receiveTransit(tx, {
        tenantId: DEMO_IDS.tenantId,
        companyId: DEMO_IDS.companyId,
        sourceDocType: 'A',
        sourceDocId,
        handledBy: DEMO_IDS.warehouseEmployeeId,
        lines: [{ batchId: created.batchId, qty }],
      }),
    );
    return {
      batchId: created.batchId,
      sourceDocId,
      batchNo: created.batchNo,
    };
  }

  async function holdingSource(
    batchId: string,
    sourceDocType: 'A' | 'B',
    sourceDocId: string,
    processorId = PROCESSOR_ID,
  ) {
    return (
      await test.database.query<{
        qty: string;
        consumed_qty: string;
      }>(
        `SELECT trim_scale(qty) AS qty,
                trim_scale(consumed_qty) AS consumed_qty
           FROM inventory_batch_processor_holding_source
          WHERE batch_id = $1::uuid
            AND processor_id = $2::uuid
            AND source_doc_type = $3
            AND source_doc_id = $4::uuid`,
        [batchId, processorId, sourceDocType, sourceDocId],
      )
    ).rows[0];
  }

  async function orderState(orderId: string) {
    return (
      await test.database.query<{
        status: string;
        version: number;
        transit_stage: string | null;
        output_batch_id: string | null;
        material_cost_amount: string | null;
      }>(
        `SELECT status,
                version,
                transit_stage,
                output_batch_id::text AS output_batch_id,
                trim_scale(material_cost_amount) AS material_cost_amount
           FROM processing_order
          WHERE id = $1::uuid`,
        [orderId],
      )
    ).rows[0];
  }

  async function batchOrderFlows(batchId: string, orderId: string) {
    return (
      await test.database.query<{
        delta: string;
        source_doc_type: string;
      }>(
        `SELECT trim_scale(delta) AS delta,
                source_doc_type
           FROM inventory_flow
          WHERE batch_id = $1::uuid
            AND source_doc_id = $2::uuid
          ORDER BY occurred_at, id`,
        [batchId, orderId],
      )
    ).rows;
  }

  async function allOrderFlows(orderId: string) {
    return (
      await test.database.query<{
        batch_id: string;
        delta: string;
        source_doc_type: string;
      }>(
        `SELECT batch_id::text AS batch_id,
                trim_scale(delta) AS delta,
                source_doc_type
           FROM inventory_flow
          WHERE source_doc_id = $1::uuid
          ORDER BY occurred_at, id`,
        [orderId],
      )
    ).rows;
  }

  async function resetExactBatch(inboundQty = '200') {
    await test.database.query(
      `DELETE FROM inventory_batch_processor_holding
        WHERE tenant_id = $1
          AND company_id = $2::uuid
          AND batch_id = $3::uuid`,
      [DEMO_IDS.tenantId, DEMO_IDS.companyId, BATCH_ID],
    );
    await test.database.query(
      `UPDATE inventory_batch
          SET inbound_qty = $2,
              referenced_qty = 0,
              in_transit_qty = 0,
              outbound_transit_qty = 0,
              pending_execution_qty = 0,
              held_by_processor_id = NULL
        WHERE id = $1::uuid`,
      [BATCH_ID, inboundQty],
    );
  }

  beforeAll(async () => {
    registerServices({ ...inventoryServices });
    test = await createTestDatabase();
    await seed(test.database);
    await test.database.query(
      `INSERT INTO company (id, tenant_id, name, code, level, status)
       VALUES ($1, $2, '第二公司', '0002', 1, '启用')
       ON CONFLICT (id) DO NOTHING`,
      [OTHER_COMPANY_ID, DEMO_IDS.tenantId],
    );
    await test.database.query(
      `INSERT INTO processor
         (id, tenant_id, company_id, processor_no, name, contact_name)
       VALUES ($1, $2, $3, NULL, '用例加工厂', '王五'),
              ($4, $2, $5, NULL, '二司加工厂', '赵六'),
              ($6, $2, $3, NULL, '同司二号加工厂', '钱七')
       ON CONFLICT (id) DO NOTHING`,
      [
        PROCESSOR_ID,
        DEMO_IDS.tenantId,
        DEMO_IDS.companyId,
        PROCESSOR_2_ID,
        OTHER_COMPANY_ID,
        PROCESSOR_3_ID,
      ],
    );
    await test.database.query(
      `INSERT INTO product
         (id, tenant_id, company_id, product_no, name, aliases, unit)
       VALUES ($1, $2, $3, NULL, '用例材料', '{}', '件'),
              ($4, $2, $5, NULL, '二司材料', '{}', '件')
       ON CONFLICT (id) DO NOTHING`,
      [
        PRODUCT_ID,
        DEMO_IDS.tenantId,
        DEMO_IDS.companyId,
        PRODUCT_2_ID,
        OTHER_COMPANY_ID,
      ],
    );
    await test.database.query(
      `INSERT INTO inventory_batch
         (id, tenant_id, company_id, product_id, batch_no, locked_unit_cost,
          inbound_qty, referenced_qty, in_transit_qty, pending_execution_qty, custodian_id)
       VALUES ($1, $2, $3, $4, 'B-UNIT-001', '10', '100000', '0', '0', '0', $5),
              ($6, $2, $3, $4, 'B-UNIT-002', '11', '100000', '0', '0', '0', $5),
              ($7, $2, $8, $9, 'B-UNIT-OTHER', '12', '100000', '0', '0', '0', $5)
       ON CONFLICT (id) DO NOTHING`,
      [
        BATCH_ID,
        DEMO_IDS.tenantId,
        DEMO_IDS.companyId,
        PRODUCT_ID,
        DEMO_IDS.ownerEmployeeId,
        BATCH_2_ID,
        '01900000-0000-7000-8000-000000001123',
        OTHER_COMPANY_ID,
        PRODUCT_2_ID,
      ],
    );
  });

  afterAll(async () => {
    await test.database.close();
  });

  beforeEach(async () => {
    await test.database.query(`DELETE FROM inventory_batch_processor_holding`);
    await test.database.query(
      `UPDATE inventory_batch
          SET inbound_qty = 100000,
              referenced_qty = 0,
              in_transit_qty = 0,
              outbound_transit_qty = 0,
              pending_execution_qty = 0,
              held_by_processor_id = NULL`,
    );
  });

  it('建单按材料行占用待执行量，取消释放', async () => {
    const created = await createOne({
      materialBatchIds: [{ batchId: BATCH_ID, qty: '100.000000' }],
      inputQty: '100',
    });
    const pending = await test.database.query<{
      id: string;
      pending_execution_qty: string;
      available_qty: string;
    }>(
      `SELECT id::text AS id,
              trim_scale(pending_execution_qty) AS pending_execution_qty,
              trim_scale(available_qty) AS available_qty
         FROM inventory_batch
        WHERE id = ANY($1::uuid[])
        ORDER BY id`,
      [[BATCH_ID, BATCH_2_ID]],
    );
    expect(pending.rows).toEqual([
      { id: BATCH_ID, pending_execution_qty: '100', available_qty: '99900' },
      { id: BATCH_2_ID, pending_execution_qty: '0', available_qty: '100000' },
    ]);

    const { ctx } = writeCtx({}, {
      params: { id: created.id },
      headers: { 'if-match': '"1"' },
    });
    const cancelled = await cancelProcessingOrder(ctx);
    expect(cancelled).toMatchObject({ status: '已取消', version: 2 });
    const released = await test.database.query<{ pending_execution_qty: string }>(
      `SELECT trim_scale(pending_execution_qty) AS pending_execution_qty
         FROM inventory_batch
        WHERE id = ANY($1::uuid[])
        ORDER BY id`,
      [[BATCH_ID, BATCH_2_ID]],
    );
    expect(released.rows.map((row) => row.pending_execution_qty)).toEqual(['0', '0']);
    const createAudit = await test.database.query<{ changes: Record<string, unknown> }>(
      `SELECT changes
         FROM audit_log
        WHERE object_id = $1 AND action = 'processing.order.create'`,
      [created.id],
    );
    expect(createAudit.rows[0]?.changes).toMatchObject({
      pendingReservations: [
        { batchId: BATCH_ID, qty: '100', pendingAfter: '100' },
      ],
    });
    const audit = await test.database.query<{ changes: Record<string, unknown> }>(
      `SELECT changes
         FROM audit_log
        WHERE object_id = $1 AND action = 'processing.order.cancel'`,
      [created.id],
    );
    expect(audit.rows[0]?.changes).toMatchObject({
      pendingReleases: [
        { batchId: BATCH_ID, qty: '100', pendingAfter: '0' },
      ],
    });
  });

  it('materials 发货把占用转在途；到货恢复占用并回到进行中，随后仍可完成', async () => {
    const created = await createOne();
    const shipped = await ship(created.id, { transitStage: 'materials' });
    expect(shipped).toMatchObject({
      status: '在途',
      transitStage: 'materials',
      version: 2,
    });
    /**
     * 料段不写成品去向（#333 复核）：去向就是单据上的加工厂，再写一个 transit_to
     * 会造出「材料在路上、去向却是回仓」的记录。列留 NULL。
     */
    expect(shipped.transitTo).toBeUndefined();
    const dest = await test.database.query<{ transit_to: string | null }>(
      `SELECT transit_to FROM processing_order WHERE id = $1::uuid`,
      [created.id],
    );
    expect(dest.rows[0]?.transit_to).toBeNull();
    const transit = await test.database.query<{
      pending_execution_qty: string;
      in_transit_qty: string;
      available_qty: string;
      held_by_processor_id: string | null;
    }>(
      `SELECT trim_scale(pending_execution_qty) AS pending_execution_qty,
              trim_scale(in_transit_qty) AS in_transit_qty,
              trim_scale(available_qty) AS available_qty,
              held_by_processor_id::text AS held_by_processor_id
         FROM inventory_batch
        WHERE id = $1::uuid`,
      [BATCH_ID],
    );
    expect(transit.rows[0]).toMatchObject({
      pending_execution_qty: '0',
      in_transit_qty: '100',
      available_qty: '99900',
      held_by_processor_id: PROCESSOR_ID,
    });

    const received = await receive(created.id, 2);
    expect(received).toMatchObject({ status: '进行中', version: 3 });
    const restored = await test.database.query<{
      pending_execution_qty: string;
      in_transit_qty: string;
      held_by_processor_id: string | null;
    }>(
      `SELECT trim_scale(pending_execution_qty) AS pending_execution_qty,
              trim_scale(in_transit_qty) AS in_transit_qty,
              held_by_processor_id::text AS held_by_processor_id
         FROM inventory_batch
        WHERE id = $1::uuid`,
      [BATCH_ID],
    );
    expect(restored.rows[0]).toMatchObject({
      pending_execution_qty: '100',
      in_transit_qty: '0',
      held_by_processor_id: PROCESSOR_ID,
    });

    const { ctx } = writeCtx({}, {
      params: { id: created.id },
      headers: { 'if-match': '"3"' },
      body: { lossQty: '4' },
    });
    const completed = await completeProcessingOrder(ctx);
    expect(completed).toMatchObject({ status: '已完成' });
  });

  it('撤销 materials 发货：在途转回占用并清掉加工厂持有人', async () => {
    const created = await createOne();
    await ship(created.id, { transitStage: 'materials' });
    const revoked = await revoke(created.id, 2);
    expect(revoked).toMatchObject({ status: '进行中', version: 3 });
    const batch = await test.database.query<{
      pending_execution_qty: string;
      in_transit_qty: string;
      held_by_processor_id: string | null;
    }>(
      `SELECT trim_scale(pending_execution_qty) AS pending_execution_qty,
              trim_scale(in_transit_qty) AS in_transit_qty,
              held_by_processor_id::text AS held_by_processor_id
         FROM inventory_batch
        WHERE id = $1::uuid`,
      [BATCH_ID],
    );
    expect(batch.rows[0]).toMatchObject({
      pending_execution_qty: '100',
      in_transit_qty: '0',
      held_by_processor_id: null,
    });
  });

  it('撤销发货必须在服务端校验原因：缺失、空白、超长全部 422，且单据仍在途', async () => {
    const created = await createOne();
    await ship(created.id, { transitStage: 'materials' });

    for (const reason of [null, '   ', 'x'.repeat(201)]) {
      await expectAppError(revoke(created.id, 2, reason), 'VALIDATION_FAILED');
    }

    const unchanged = await test.database.query<{
      status: string;
      version: number;
    }>(
      `SELECT status, version
         FROM processing_order
        WHERE id = $1::uuid`,
      [created.id],
    );
    expect(unchanged.rows[0]).toMatchObject({ status: '在途', version: 2 });
  });

  it('finished 发货生成在途产出批次；到货后转可用并完成', async () => {
    const created = await createOne();
    const shipped = await ship(created.id, {
      transitStage: 'finished',
      transitTo: 'warehouse',
      lossQty: '4',
      custodianId: DEMO_IDS.ownerEmployeeId,
    });
    expect(shipped).toMatchObject({ status: '在途', transitStage: 'finished', version: 2 });
    const detail = (await getProcessingOrder(
      readCtx({}, { params: { id: created.id } }),
    )) as ProcessingOrderDetail;
    expect(detail.outputBatchId).not.toBeNull();
    expect(detail.sellableQty).toBe('96');

    const output = await test.database.query<{
      in_transit_qty: string;
      available_qty: string;
    }>(
      `SELECT trim_scale(in_transit_qty) AS in_transit_qty,
              trim_scale(available_qty) AS available_qty
         FROM inventory_batch
        WHERE id = $1::uuid`,
      [detail.outputBatchId],
    );
    expect(output.rows[0]).toMatchObject({ in_transit_qty: '96', available_qty: '0' });

    const received = await receive(created.id, 2);
    expect(received).toMatchObject({ status: '已完成', version: 3 });
    const arrived = await test.database.query<{
      in_transit_qty: string;
      available_qty: string;
    }>(
      `SELECT trim_scale(in_transit_qty) AS in_transit_qty,
              trim_scale(available_qty) AS available_qty
         FROM inventory_batch
        WHERE id = $1::uuid`,
      [detail.outputBatchId],
    );
    expect(arrived.rows[0]).toMatchObject({ in_transit_qty: '0', available_qty: '96' });
  });

  it('发货只认 ship，到货只认 approve；只有 update → 403', async () => {
    // D106：经手人自己的单可以推进，所以「没有 ship / approve」的拒绝必须换一个不是经手人的身份。
    const notHandler = {
      scope: UPDATE_ONLY_SCOPE,
      actorId: DEMO_IDS.managerEmployeeId,
      employeeId: DEMO_IDS.managerEmployeeId,
    };
    const created = await createOne();
    await expectAppError(
      shipProcessingOrder(
        writeCtx(
          notHandler,
          {
            params: { id: created.id },
            headers: { 'if-match': '"1"' },
            body: { transitStage: 'materials' },
          },
        ).ctx,
      ),
      'FORBIDDEN',
    );

    await ship(created.id, { transitStage: 'materials' });
    await expectAppError(
      receiveProcessingOrder(
        writeCtx(
          notHandler,
          { params: { id: created.id }, headers: { 'if-match': '"2"' } },
        ).ctx,
      ),
      'FORBIDDEN',
    );

    const completeDenied = await createOne();
    await expectAppError(
      completeProcessingOrder(
        writeCtx(
          notHandler,
          {
            params: { id: completeDenied.id },
            headers: { 'if-match': '"1"' },
            body: { lossQty: '4' },
          },
        ).ctx,
      ),
      'FORBIDDEN',
    );
  });

  it('D106 经手人自带豁免：一个权限点都没有，自己开的单也能发货 / 到货 / 完成', async () => {
    // 一个权限点都不给：能通过只可能来自「本单经手人」这一半。
    const handlerOnly = { scope: [] as ScopeMatrix };

    const materials = await createOne();
    await shipProcessingOrder(
      writeCtx(handlerOnly, {
        params: { id: materials.id },
        headers: { 'if-match': '"1"' },
        body: { transitStage: 'materials' },
      }).ctx,
    );
    await expect(
      receiveProcessingOrder(
        writeCtx(handlerOnly, {
          params: { id: materials.id },
          headers: { 'if-match': '"2"' },
        }).ctx,
      ),
    ).resolves.toMatchObject({ status: '进行中' });

    const completed = await createOne();
    await expect(
      completeProcessingOrder(
        writeCtx(handlerOnly, {
          params: { id: completed.id },
          headers: { 'if-match': '"1"' },
          body: { lossQty: '4' },
        }).ctx,
      ),
    ).resolves.toMatchObject({ status: '已完成' });
  });

  it('完成：全损耗需要确认，写入快照并生成 C 草稿', async () => {
    const created = await createOne();
    const { ctx, state } = writeCtx({}, {
      params: { id: created.id },
      headers: { 'if-match': '"1"' },
      body: { lossQty: '100', confirmFullLoss: true },
    });
    const completed = await completeProcessingOrder(ctx);

    expect(completed).toMatchObject({
      id: created.id,
      status: '已完成',
      lossQty: '100',
      sellableQty: '0',
      outputBatch: null,
      lossRecord: { lossQty: '100' },
    });
    expect(state.headers.ETag).toBe('"2"');
    const snapshot = await test.database.query<{ material_cost_amount: string; loss_amount: string }>(
      `SELECT trim_scale(material_cost_amount) AS material_cost_amount,
              trim_scale(loss_amount) AS loss_amount
         FROM processing_order WHERE id = $1`,
      [created.id],
    );
    expect(snapshot.rows[0]).toEqual({
      material_cost_amount: '1000',
      loss_amount: '1100',
    });

    const detail = await getProcessingOrder(
      readCtx({}, { params: { id: created.id } }),
    );
    expect(detail.outputBatchId).toBeNull();
    expect(detail.lossRecord).toEqual({
      lossQty: '100',
      amount: '1100',
      recordedAt: detail.updatedAt,
    });
  });

  it('完成：扣减材料批次、生成产出批次与流水、完成审计（#99 B 链路）', async () => {
    const created = await createOne();
    const available = async (batchId: string): Promise<number> => {
      const result = await test.database.query<{ available_qty: string }>(
        `SELECT trim_scale(available_qty) AS available_qty
           FROM inventory_batch WHERE id = $1::uuid`,
        [batchId],
      );
      return Number(result.rows[0]?.available_qty);
    };
    const before = await available(BATCH_ID);

    const { ctx, state } = writeCtx({}, {
      params: { id: created.id },
      headers: { 'if-match': '"1"' },
      body: { lossQty: '4' },
    });
    const completed = await completeProcessingOrder(ctx);

    expect(completed).toMatchObject({ status: '已完成', lossQty: '4', sellableQty: '96' });
    expect(completed.outputBatch).toMatchObject({ qty: '96' });
    expect(state.headers.ETag).toBe('"2"');
    // 建单占用 100 使可用量少 100；完成先释放占用再扣 100，净值不变。
    expect(await available(BATCH_ID)).toBe(before);

    const flows = (
      await test.database.query(
        `SELECT trim_scale(f.delta)::text AS delta,
                f.source_doc_type,
                b.product_id::text AS product_id
           FROM inventory_flow f
           JOIN inventory_batch b ON b.id = f.batch_id
          WHERE f.source_doc_id = $1
          ORDER BY f.delta`,
        [created.id],
      )
    ).rows as { delta: string; source_doc_type: string; product_id: string }[];
    expect(flows.map((row) => Number(row.delta))).toEqual([-100, 96]);
    expect(flows.every((row) => row.source_doc_type === 'B')).toBe(true);

    const output = (
      await test.database.query(
        `SELECT trim_scale(inbound_qty)::text AS qty,
                trim_scale(locked_unit_cost)::text AS cost,
                custodian_id::text AS custodian
           FROM inventory_batch WHERE id = $1::uuid`,
        [completed.outputBatch?.id],
      )
    ).rows[0] as { qty: string; cost: string; custodian: string };
    expect(Number(output.qty)).toBe(96);
    // 材料 100×10 + 加工费 100 = 1100，摊到 96 件。
    expect(Number(output.cost)).toBeCloseTo(1100 / 96, 6);
    expect(output.custodian).toBe(DEMO_IDS.ownerEmployeeId);

    const audit = await test.database.query<{ action: string; changes: Record<string, unknown> }>(
      `SELECT action, changes
         FROM audit_log
        WHERE object_id = $1 AND action = 'processing.order.complete'`,
      [created.id],
    );
    expect(audit.rows).toHaveLength(1);
    expect(audit.rows[0]?.changes).toMatchObject({
      pendingReleases: [
        { batchId: BATCH_ID, qty: '100', pendingAfter: '0' },
      ],
    });

    const detail = await getProcessingOrder(
      readCtx({}, { params: { id: created.id } }),
    );
    expect(detail.outputBatchId).toBe(completed.outputBatch?.id);
    expect(detail.lossRecord).toEqual({
      lossQty: '4',
      amount: '44',
      recordedAt: detail.updatedAt,
    });
  });

  it('完成：无损耗时不生成损失记录，产出批次仍可回读', async () => {
    const created = await createOne();
    const { ctx } = writeCtx({}, {
      params: { id: created.id },
      headers: { 'if-match': '"1"' },
      body: { lossQty: '0' },
    });
    const completed = await completeProcessingOrder(ctx);

    const detail = await getProcessingOrder(
      readCtx({}, { params: { id: created.id } }),
    );
    expect(detail.outputBatchId).toBe(completed.outputBatch?.id);
    expect(detail.lossRecord).toBeNull();
  });

  it('待执行占用不足：整单拒绝，材料未扣且不生成流水 / 产出批次（#99 B 回滚）', async () => {
    const created = await createOne();
    const before = (
      await test.database.query<{
        inbound_qty: string;
        referenced_qty: string;
        pending_execution_qty: string;
      }>(
        `SELECT trim_scale(inbound_qty) AS inbound_qty,
                trim_scale(referenced_qty) AS referenced_qty,
                trim_scale(pending_execution_qty) AS pending_execution_qty
           FROM inventory_batch WHERE id = $1::uuid`,
        [BATCH_ID],
      )
    ).rows[0]!;

    // 人为破坏本单占用记录：完成时释放 100 失败，整笔事务回滚。
    await test.database.query(
      `UPDATE inventory_batch
          SET pending_execution_qty = 1
        WHERE id = $1::uuid`,
      [BATCH_ID],
    );
    let failure: unknown;
    try {
      const { ctx } = writeCtx({}, {
        params: { id: created.id },
        headers: { 'if-match': '"1"' },
        body: { lossQty: '4' },
      });
      failure = await completeProcessingOrder(ctx).catch((error: unknown) => error);
    } finally {
      await test.database.query(
        `UPDATE inventory_batch
            SET referenced_qty = $1::amount,
                pending_execution_qty = $2::amount
          WHERE id = $3::uuid`,
        [before.referenced_qty, before.pending_execution_qty, BATCH_ID],
      );
    }
    // #269：加工领料必须说「加工领料」，并带批次标识，不能沿用盘点口吻。
    expect(failure).toBeInstanceOf(AppError);
    expect(failure).toMatchObject({ code: 'VERSION_CONFLICT' });
    const failureMessage = (failure as AppError).message;
    expect(failureMessage).toContain('加工领料前待执行占用不足');
    expect(failureMessage).toContain('B-UNIT-001');
    expect(failureMessage).not.toContain('盘亏');

    const batch = (
      await test.database.query<{ inbound_qty: string }>(
        `SELECT trim_scale(inbound_qty) AS inbound_qty
           FROM inventory_batch WHERE id = $1::uuid`,
        [BATCH_ID],
      )
    ).rows[0]!;
    expect(batch.inbound_qty).toBe(before.inbound_qty);
    const flows = await test.database.query(
      `SELECT id FROM inventory_flow WHERE source_doc_id = $1::uuid`,
      [created.id],
    );
    expect(flows.rows).toEqual([]);
    const state = await test.database.query<{ status: string }>(
      `SELECT status FROM processing_order WHERE id = $1::uuid`,
      [created.id],
    );
    expect(state.rows[0]?.status).toBe('进行中');
  });

  it('开单：B 单号、材料批次、费用、损耗 / 可售量、审计均落库', async () => {
    const created = await createOne({
      materialBatchIds: [
        { batchId: BATCH_ID, qty: '60.000000' },
        { batchId: BATCH_2_ID, qty: '40.000000' },
      ],
      inputQty: '100',
      lossQty: '4',
      attributionDoc: 'E-0001-20261105-0001',
      fees: [FEE, { feeName: '运杂费', qty: '2', unitPrice: '5.5', amount: '11' }],
    });

    expect(created.id).toMatch(/^[0-9a-f-]{36}$/i);
    expect(created.tenantId).toBe(DEMO_IDS.tenantId);
    expect(created.companyId).toBe(DEMO_IDS.companyId);
    expect(created.orderNo).toMatch(/^B-0001-\d{8}-\d{4}$/);
    expect(created.processorName).toBe('用例加工厂');
    expect(created.status).toBe('进行中');
    expect(created.version).toBe(1);
    expect(created.materialBatchIds).toEqual([
      { batchId: BATCH_ID, qty: '60.000000' },
      { batchId: BATCH_2_ID, qty: '40.000000' },
    ]);
    expect(created.fees).toEqual([
      FEE,
      { feeName: '运杂费', qty: '2', unitPrice: '5.5', amount: '11', remark: null },
    ]);
    expect(created.inputQty).toBe('100');
    expect(created.lossQty).toBe('4');
    expect(created.sellableQty).toBe('96');
    expect(created.attributionDoc).toBe('E-0001-20261105-0001');
    expect(typeof created.inputQty).toBe('string');
    expect(typeof created.fees[0]?.amount).toBe('string');

    const detail = (await getProcessingOrder(
      readCtx({}, { params: { id: created.id } }),
    )) as ProcessingOrderDetail;
    expect(detail.outputBatchId).toBeNull();
    expect(detail.lossRecord).toBeNull();
    expect(detail.cancelable).toEqual({ allowed: true, reason: null });

    const audit = await test.database.query<{
      action: string;
      object_type: string;
      result: string;
    }>(
      `SELECT action, object_type, result
         FROM audit_log
        WHERE object_id = $1`,
      [created.id],
    );
    expect(audit.rows).toEqual([
      {
        action: 'processing.order.create',
        object_type: 'processing_order',
        result: 'success',
      },
    ]);

    await expectAppError(
      createProcessingOrder(
        writeCtx({}, {
          body: {
            companyId: DEMO_IDS.companyId,
            processorId: PROCESSOR_ID,
            outputProductId: PRODUCT_ID,
            handlerId: DEMO_IDS.ownerEmployeeId,
            materialBatchIds: [],
            inputQty: '1',
            fees: [FEE],
          },
        }).ctx,
      ),
      'VALIDATION_FAILED',
    );

    await expectAppError(
      createProcessingOrder(
        writeCtx({}, {
          body: {
            companyId: DEMO_IDS.companyId,
            processorId: PROCESSOR_ID,
            outputProductId: PRODUCT_ID,
            handlerId: DEMO_IDS.ownerEmployeeId,
            materialBatchIds: [{ batchId: BATCH_ID, qty: '5.000000' }],
            inputQty: '5',
            lossQty: '6',
            fees: [FEE],
          },
        }).ctx,
      ),
      'VALIDATION_FAILED',
    );
  });

  it('D15 / D22 / D52①：非法公司、跨公司加工厂 / 批次、AI 开单均拒绝', async () => {
    await expectAppError(
      createProcessingOrder(
        writeCtx({}, {
          body: {
            companyId: OTHER_COMPANY_ID,
            processorId: PROCESSOR_2_ID,
            outputProductId: PRODUCT_2_ID,
            handlerId: DEMO_IDS.ownerEmployeeId,
            materialBatchIds: [{ batchId: BATCH_ID, qty: '1.000000' }],
            inputQty: '1',
            fees: [FEE],
          },
        }).ctx,
      ),
      'FORBIDDEN',
    );

    await expectAppError(
      createProcessingOrder(
        writeCtx({}, {
          body: {
            companyId: DEMO_IDS.companyId,
            processorId: PROCESSOR_2_ID,
            outputProductId: PRODUCT_ID,
            handlerId: DEMO_IDS.ownerEmployeeId,
            materialBatchIds: [{ batchId: BATCH_ID, qty: '1.000000' }],
            inputQty: '1',
            fees: [FEE],
          },
        }).ctx,
      ),
      'VALIDATION_FAILED',
    );

    await expectAppError(
      createProcessingOrder(
        writeCtx({}, {
          body: {
            companyId: DEMO_IDS.companyId,
            processorId: PROCESSOR_ID,
            outputProductId: PRODUCT_ID,
            handlerId: DEMO_IDS.ownerEmployeeId,
            materialBatchIds: [
              { batchId: '01900000-0000-7000-8000-000000001123', qty: '1.000000' },
            ],
            inputQty: '1',
            fees: [FEE],
          },
        }).ctx,
      ),
      'VALIDATION_FAILED',
    );

    await expectAppError(
      createProcessingOrder(
        writeCtx({}, {
          principal: aiPrincipal(),
          auditReason: 'AI 尝试开加工单',
          body: {
            companyId: DEMO_IDS.companyId,
            processorId: PROCESSOR_ID,
            outputProductId: PRODUCT_ID,
            handlerId: DEMO_IDS.ownerEmployeeId,
            materialBatchIds: [{ batchId: BATCH_ID, qty: '1.000000' }],
            inputQty: '1',
            fees: [FEE],
          },
        }).ctx,
      ),
      'AI_ACTION_FORBIDDEN',
    );

    await expectAppError(
      createProcessingOrder(
        writeCtx({ scope: READ_ONLY_SCOPE }, {
          body: {
            companyId: DEMO_IDS.companyId,
            processorId: PROCESSOR_ID,
            outputProductId: PRODUCT_ID,
            handlerId: DEMO_IDS.ownerEmployeeId,
            materialBatchIds: [{ batchId: BATCH_ID, qty: '1.000000' }],
            inputQty: '1',
            fees: [FEE],
          },
        }).ctx,
      ),
      'FORBIDDEN',
    );
  });

  it('详情 / 列表：加工厂 / 状态 / 单号关键字过滤，跨公司不可见，普通读不记审计', async () => {
    const created = await createOne({ fees: [FEE] });

    const byProcessor = await listProcessingOrders(
      readCtx({}, { query: { processorId: PROCESSOR_ID } }),
    );
    expect(byProcessor.items.map((item) => item.id)).toContain(created.id);

    const byStatus = await listProcessingOrders(
      readCtx({}, { query: { status: '进行中', keyword: created.orderNo } }),
    );
    expect(byStatus.items.map((item) => item.id)).toEqual([created.id]);

    const byName = await listProcessingOrders(
      readCtx({}, { query: { keyword: '用例加工厂' } }),
    );
    expect(byName.items.map((item) => item.id)).toContain(created.id);

    const outside = principal({ companyIds: [OTHER_COMPANY_ID] });
    const outsideList = await listProcessingOrders(
      readCtx(outside, { query: { keyword: created.orderNo } }),
    );
    expect(outsideList.items).toHaveLength(0);
    await expectAppError(
      getProcessingOrder(readCtx(outside, { params: { id: created.id } })),
      'NOT_FOUND',
    );

    const reads = await test.database.query<{ count: string }>(
      `SELECT count(*)::text AS count
         FROM audit_log
        WHERE action IN (
          'processing.order.list.read',
          'processing.order.detail.read'
        )`,
    );
    expect(reads.rows[0]?.count).toBe('0');
  });

  it('修改：If-Match 必填、版本冲突、仅进行中、替换批次 / 费用；AI 修改禁止', async () => {
    const created = await createOne({ lossQty: '4' });

    await expectAppError(
      updateProcessingOrder(
        writeCtx({}, {
          params: { id: created.id },
          body: { auxMaterials: '新辅料' },
        }).ctx,
      ),
      'PRECONDITION_REQUIRED',
    );
    await expectAppError(
      updateProcessingOrder(
        writeCtx({}, {
          params: { id: created.id },
          headers: { 'if-match': '"9"' },
          body: { auxMaterials: '新辅料' },
        }).ctx,
      ),
      'VERSION_CONFLICT',
    );
    await expectAppError(
      updateProcessingOrder(
        writeCtx({}, {
          params: { id: created.id },
          headers: { 'if-match': '"1"' },
          body: { inputQty: '3' },
        }).ctx,
      ),
      'VALIDATION_FAILED',
    );
    await expectAppError(
      updateProcessingOrder(
        writeCtx({}, {
          params: { id: created.id },
          headers: { 'if-match': '"1"' },
          body: { fees: [] },
        }).ctx,
      ),
      'VALIDATION_FAILED',
    );
    const unchanged = await getProcessingOrder(
      readCtx({}, { params: { id: created.id } }),
    );
    expect(unchanged.fees).toEqual(created.fees);
    expect(unchanged.outputBatchId).toBeNull();
    expect(unchanged.lossRecord).toBeNull();

    const { ctx, state } = writeCtx({}, {
      params: { id: created.id },
      headers: { 'if-match': '"1"' },
      body: {
        materialBatchIds: [{ batchId: BATCH_2_ID, qty: '120.000000' }],
        inputQty: '120',
        auxMaterials: null,
        attributionDoc: 'N-0001-20261105-0002',
        fees: [{ feeName: '运杂费', qty: '1', unitPrice: '8', amount: '8' }],
      },
    });
    const updated = await updateProcessingOrder(ctx);
    expect(state.headers.ETag).toBe('"2"');
    expect(updated.version).toBe(2);
    expect(updated.materialBatchIds).toEqual([
      { batchId: BATCH_2_ID, qty: '120.000000' },
    ]);
    expect(updated.inputQty).toBe('120');
    expect(updated.lossQty).toBe('4');
    expect(updated.sellableQty).toBe('116');
    expect(updated.auxMaterials).toBeNull();
    expect(updated.attributionDoc).toBe('N-0001-20261105-0002');
    expect(updated.fees).toEqual([
      { feeName: '运杂费', qty: '1', unitPrice: '8', amount: '8', remark: null },
    ]);

    // 契约 ai.policy=forbid：AI 直接改加工单一律拒绝，且不落库。
    const aiUpdate = writeCtx({}, {
      principal: aiPrincipal(),
      auditReason: 'AI 修改加工单备注',
      params: { id: created.id },
      headers: { 'if-match': '"2"' },
      body: { auxMaterials: 'AI 修改' },
    });
    await expectAppError(updateProcessingOrder(aiUpdate.ctx), 'AI_ACTION_FORBIDDEN');
    const afterAi = await getProcessingOrder(
      readCtx({}, { params: { id: created.id } }),
    );
    expect(afterAi.auxMaterials).toBeNull();
    expect(afterAi.version).toBe(2);

    const completed = await createOne();
    await test.database.query(
      `UPDATE processing_order SET status = '已完成' WHERE id = $1`,
      [completed.id],
    );
    await expectAppError(
      updateProcessingOrder(
        writeCtx({}, {
          params: { id: completed.id },
          headers: { 'if-match': '"1"' },
          body: { handlerId: DEMO_IDS.ownerEmployeeId },
        }).ctx,
      ),
      'VALIDATION_FAILED',
    );

    const audit = await test.database.query<{ count: string }>(
      `SELECT count(*)::text AS count
         FROM audit_log
        WHERE action = 'processing.order.update'
          AND object_id = $1
          AND result = 'success'`,
      [created.id],
    );
    expect(audit.rows[0]?.count).toBe('1');
  });

  it('取消：D21 有下游 / 已完成拒绝，AI 禁止；成功置已取消并记审计', async () => {
    const withDownstream = await createOne();
    await test.database.query(
      `INSERT INTO inventory_flow
         (id, tenant_id, company_id, batch_id, delta, source_doc_type, source_doc_id, handled_by)
       VALUES ($1, $2, $3, $4, '-1', 'B', $5, $6)`,
      [
        FLOW_ID,
        DEMO_IDS.tenantId,
        DEMO_IDS.companyId,
        BATCH_ID,
        withDownstream.id,
        DEMO_IDS.ownerEmployeeId,
      ],
    );
    await expectAppError(
      cancelProcessingOrder(
        writeCtx({}, {
          params: { id: withDownstream.id },
          headers: { 'if-match': '"1"' },
        }).ctx,
      ),
      'VERSION_CONFLICT',
    );

    const completed = await createOne();
    await test.database.query(
      `UPDATE processing_order SET status = '已完成' WHERE id = $1`,
      [completed.id],
    );
    await expectAppError(
      cancelProcessingOrder(
        writeCtx({}, {
          params: { id: completed.id },
          headers: { 'if-match': '"1"' },
        }).ctx,
      ),
      'VALIDATION_FAILED',
    );

    const aiTarget = await createOne();
    await expectAppError(
      cancelProcessingOrder(
        writeCtx({}, {
          principal: aiPrincipal(),
          auditReason: 'AI 尝试取消加工单',
          params: { id: aiTarget.id },
          headers: { 'if-match': '"1"' },
        }).ctx,
      ),
      'AI_ACTION_FORBIDDEN',
    );

    const created = await createOne();
    const { ctx, state } = writeCtx({}, {
      params: { id: created.id },
      headers: { 'if-match': '"1"' },
    });
    const cancelled = await cancelProcessingOrder(ctx);
    expect(state.headers.ETag).toBe('"2"');
    expect(cancelled.status).toBe('已取消');
    expect(cancelled.version).toBe(2);

    await expectAppError(
      cancelProcessingOrder(
        writeCtx({}, {
          params: { id: created.id },
          headers: { 'if-match': '"2"' },
        }).ctx,
      ),
      'VALIDATION_FAILED',
    );

    const audit = await test.database.query<{ action: string; result: string }>(
      `SELECT action, result
         FROM audit_log
        WHERE object_id = $1
        ORDER BY action`,
      [created.id],
    );
    expect(audit.rows).toContainEqual({
      action: 'processing.order.cancel',
      result: 'success',
    });

    const detail = (await getProcessingOrder(
      readCtx({}, { params: { id: created.id } }),
    )) as ProcessingOrderDetail;
    expect(detail.cancelable).toEqual({
      allowed: false,
      reason: 'already_cancelled',
    });
  });

  it('B3：改单变更投入批次时同事务释放旧批次待执行占用并重占新批次', async () => {
    const pendingOf = async (batchId: string): Promise<string> => {
      const res = await test.database.query<{ pending_execution_qty: string }>(
        `SELECT trim_scale(pending_execution_qty) AS pending_execution_qty
           FROM inventory_batch WHERE id = $1::uuid`,
        [batchId],
      );
      return res.rows[0]!.pending_execution_qty;
    };

    const before1 = Number(await pendingOf(BATCH_ID));
    const before2 = Number(await pendingOf(BATCH_2_ID));

    const created = await createOne({
      materialBatchIds: [{ batchId: BATCH_ID, qty: '25.000000' }],
      inputQty: '25',
    });
    expect(Number(await pendingOf(BATCH_ID))).toBe(before1 + 25);
    expect(Number(await pendingOf(BATCH_2_ID))).toBe(before2);

    const updated = await updateProcessingOrder(
      writeCtx({}, {
        params: { id: created.id },
        headers: { 'if-match': '"1"' },
        body: {
          materialBatchIds: [{ batchId: BATCH_2_ID, qty: '30.000000' }],
          inputQty: '30',
        },
      }).ctx,
    );
    expect(updated.version).toBe(2);
    expect(Number(await pendingOf(BATCH_ID))).toBe(before1);
    expect(Number(await pendingOf(BATCH_2_ID))).toBe(before2 + 30);

    await expectAppError(
      updateProcessingOrder(
        writeCtx({}, {
          params: { id: created.id },
          headers: { 'if-match': '"2"' },
          body: {
            materialBatchIds: [{ batchId: BATCH_ID, qty: '999999.000000' }],
            inputQty: '999999',
          },
        }).ctx,
      ),
      'VERSION_CONFLICT',
    );
    expect(Number(await pendingOf(BATCH_ID))).toBe(before1);
    expect(Number(await pendingOf(BATCH_2_ID))).toBe(before2 + 30);
  });

  it('B6：小数材料用量（1.5 / 0.5）完成与成品发运负数格式化正确，不产生 -1.-5', async () => {
    const fractionalComplete = await createOne({
      materialBatchIds: [{ batchId: BATCH_ID, qty: '1.500000' }],
      inputQty: '1.5',
      lossQty: '0.5',
    });
    const completed = await completeProcessingOrder(
      writeCtx({}, {
        params: { id: fractionalComplete.id },
        headers: { 'if-match': '"1"' },
        body: {
          lossQty: '0.5',
          auxMaterials: '零头辅料',
          fees: [FEE],
        },
      }).ctx,
    );
    expect(completed.status).toBe('已完成');
    expect(completed.sellableQty).toBe('1');

    const matFlows = await test.database.query<{ delta: string }>(
      `SELECT trim_scale(delta) AS delta
         FROM inventory_flow
        WHERE source_doc_type = 'B' AND source_doc_id = $1::uuid AND delta < 0`,
      [fractionalComplete.id],
    );
    expect(matFlows.rows[0]?.delta).toBe('-1.5');

    const fractionalShip = await createOne({
      materialBatchIds: [{ batchId: BATCH_ID, qty: '0.500000' }],
      inputQty: '0.5',
      lossQty: null,
    });
    const shipped = await ship(
      fractionalShip.id,
      {
        transitStage: 'finished',
        transitTo: 'warehouse',
        lossQty: '0',
        custodianId: DEMO_IDS.ownerEmployeeId,
      },
      1,
    );
    expect(shipped.status).toBe('在途');
  });

  it('B10：无 processing.view_price 时列表/详情/改单/发收货/验收金额均脱敏为 null', async () => {
    const noPriceScope: ScopeMatrix = [
      {
        domain: 'processing',
        actions: ['read', 'read_all', 'create', 'update', 'ship', 'approve'],
      },
    ];
    const created = await createOne({}, { scope: noPriceScope });
    expect(created.fees[0]).toMatchObject({ unitPrice: null, amount: null });

    const detail = await getProcessingOrder(
      readCtx({ scope: noPriceScope }, { params: { id: created.id } }),
    );
    expect(detail.fees[0]).toMatchObject({ unitPrice: null, amount: null });

    const page = await listProcessingOrders(readCtx({ scope: noPriceScope }));
    const row = page.items.find((item) => item.id === created.id)!;
    expect(row.fees[0]).toMatchObject({ unitPrice: null, amount: null });

    const updated = await updateProcessingOrder(
      writeCtx({ scope: noPriceScope }, {
        params: { id: created.id },
        headers: { 'if-match': '"1"' },
        body: { fees: [{ feeName: '运杂费', qty: '1', unitPrice: '8', amount: '8' }] },
      }).ctx,
    );
    expect(updated.fees[0]).toMatchObject({ unitPrice: null, amount: null });

    const completed = await completeProcessingOrder(
      writeCtx({ scope: noPriceScope }, {
        params: { id: created.id },
        headers: { 'if-match': '"2"' },
        body: {
          lossQty: '10',
        },
      }).ctx,
    );
    expect(completed.status).toBe('已完成');
    expect(completed.outputBatch?.lockedUnitCost).toBeNull();

    const completedDetail = await getProcessingOrder(
      readCtx({ scope: noPriceScope }, { params: { id: created.id } }),
    );
    expect(completedDetail.fees[0]).toMatchObject({ unitPrice: null, amount: null });
    expect(completedDetail.lossRecord).toMatchObject({ lossQty: '10', amount: null });

    const completedPage = await listProcessingOrders(readCtx({ scope: noPriceScope }));
    const completedRow = completedPage.items.find((item) => item.id === created.id)!;
    expect(completedRow.fees[0]).toMatchObject({ unitPrice: null, amount: null });
  });

  it('B12：加工单发货后撤销发货，净流水归零时允许取消', async () => {
    const created = await createOne({
      materialBatchIds: [{ batchId: BATCH_ID, qty: '10.000000' }],
      inputQty: '10',
    });
    const shipped = await ship(created.id, { transitStage: 'materials' }, 1);
    expect(shipped.status).toBe('在途');

    const revoked = await revoke(created.id, 2, '厂方设备故障退回');
    expect(revoked.status).toBe('进行中');

    const detailAfterRevoke = await getProcessingOrder(
      readCtx({}, { params: { id: created.id } }),
    );
    expect(detailAfterRevoke.cancelable).toEqual({ allowed: true, reason: null });

    const cancelled = await cancelProcessingOrder(
      writeCtx({}, {
        params: { id: created.id },
        headers: { 'if-match': '"3"' },
      }).ctx,
    );
    expect(cancelled.status).toBe('已取消');
  });

  it('试点1：PATCH 只改投入量或只改材料行时按合并后的原字段校验材料合计，拒绝且原单/占用不变', async () => {
    const cases: Record<string, unknown>[] = [
      { inputQty: '150' },
      { materialBatchIds: [{ batchId: BATCH_ID, qty: '30.000000' }] },
      {
        inputQty: '100',
        materialBatchIds: [{ batchId: BATCH_ID, qty: '30.000000' }],
      },
    ];
    for (const body of cases) {
      const pendingBefore = Number(
        (
          await test.database.query<{ pending: string }>(
            `SELECT trim_scale(pending_execution_qty) AS pending
               FROM inventory_batch WHERE id = $1::uuid`,
            [BATCH_ID],
          )
        ).rows[0]?.pending,
      );
      const created = await createOne();
      await expectAppError(
        updateProcessingOrder(
          writeCtx({}, {
            params: { id: created.id },
            headers: { 'if-match': '"1"' },
            body,
          }).ctx,
        ),
        'VALIDATION_FAILED',
      );
      const row = await test.database.query<{
        input_qty: string;
        version: number;
        pending_execution_qty: string;
      }>(
        `SELECT trim_scale(o.input_qty) AS input_qty,
                o.version,
                trim_scale(b.pending_execution_qty) AS pending_execution_qty
           FROM processing_order o
           JOIN inventory_batch b
             ON b.id = $2::uuid AND b.tenant_id = o.tenant_id
          WHERE o.id = $1::uuid`,
        [created.id, BATCH_ID],
      );
      expect(row.rows[0]).toEqual({
        input_qty: '100',
        version: 1,
        pending_execution_qty: String(pendingBefore + 100),
      });
      const materials = await test.database.query<{ qty: string }>(
        `SELECT trim_scale(qty) AS qty
           FROM processing_order_material_batch
          WHERE order_id = $1::uuid`,
        [created.id],
      );
      expect(materials.rows).toEqual([{ qty: '100' }]);
    }

    // 合法同总额换批：即使补丁没带 inputQty，也按原投入量 100 合并校验并保存。
    const pendingBeforeSwap = await test.database.query<{
      id: string;
      pending_execution_qty: string;
    }>(
      `SELECT id::text AS id, trim_scale(pending_execution_qty) AS pending_execution_qty
         FROM inventory_batch
        WHERE id = ANY($1::uuid[])
        ORDER BY id`,
      [[BATCH_ID, BATCH_2_ID]],
    );
    const beforeById = new Map(
      pendingBeforeSwap.rows.map((row) => [row.id, row.pending_execution_qty]),
    );
    const swap = await createOne();
    const updated = await updateProcessingOrder(
      writeCtx({}, {
        params: { id: swap.id },
        headers: { 'if-match': '"1"' },
        body: { materialBatchIds: [{ batchId: BATCH_2_ID, qty: '100.000000' }] },
      }).ctx,
    );
    expect(updated).toMatchObject({
      version: 2,
      inputQty: '100',
      materialBatchIds: [{ batchId: BATCH_2_ID, qty: '100.000000' }],
    });
    const pending = await test.database.query<{ id: string; pending_execution_qty: string }>(
      `SELECT id::text AS id, trim_scale(pending_execution_qty) AS pending_execution_qty
         FROM inventory_batch
        WHERE id = ANY($1::uuid[])
        ORDER BY id`,
      [[BATCH_ID, BATCH_2_ID]],
    );
    expect(Number(pending.rows[0]?.pending_execution_qty)).toBe(
      Number(beforeById.get(BATCH_ID)) + 100 - 100,
    );
    expect(Number(pending.rows[1]?.pending_execution_qty)).toBe(
      Number(beforeById.get(BATCH_2_ID)) + 100,
    );
  });

  it('试点1：完成与成品发运遇到历史不一致材料行时拒绝，不扣料、不产出、不写流水', async () => {
    for (const scenario of [
      { mode: 'complete' as const, materialQty: '150', inputQty: '100' },
      { mode: 'complete' as const, materialQty: '30', inputQty: '100' },
      { mode: 'ship' as const, materialQty: '150', inputQty: '100' },
      { mode: 'ship' as const, materialQty: '30', inputQty: '100' },
    ]) {
      const pendingBefore = Number(
        (
          await test.database.query<{ pending: string }>(
            `SELECT trim_scale(pending_execution_qty) AS pending
               FROM inventory_batch WHERE id = $1::uuid`,
            [BATCH_ID],
          )
        ).rows[0]?.pending,
      );
      const created = await createOne();
      await test.database.query(
        `UPDATE processing_order_material_batch
            SET qty = $1::amount
          WHERE order_id = $2::uuid`,
        [scenario.materialQty, created.id],
      );
      const failure = scenario.mode === 'complete'
        ? completeProcessingOrder(
            writeCtx({}, {
              params: { id: created.id },
              headers: { 'if-match': '"1"' },
              body: { lossQty: '0' },
            }).ctx,
          )
        : shipProcessingOrder(
            writeCtx({}, {
              params: { id: created.id },
              headers: { 'if-match': '"1"' },
              body: {
                transitStage: 'finished',
                transitTo: 'warehouse',
                lossQty: '0',
                custodianId: DEMO_IDS.ownerEmployeeId,
              },
            }).ctx,
          );
      await expect(failure).rejects.toMatchObject({
        code: 'VALIDATION_FAILED',
        details: { reason: 'MATERIAL_QTY_MISMATCH' },
      });
      const order = await test.database.query<{
        status: string;
        version: number;
        output_batch_id: string | null;
      }>(
        `SELECT status, version, output_batch_id
           FROM processing_order
          WHERE id = $1::uuid`,
        [created.id],
      );
      expect(order.rows[0]).toEqual({ status: '进行中', version: 1, output_batch_id: null });
      const batch = await test.database.query<{
        inbound_qty: string;
        pending_execution_qty: string;
      }>(
        `SELECT trim_scale(inbound_qty) AS inbound_qty,
                trim_scale(pending_execution_qty) AS pending_execution_qty
           FROM inventory_batch
          WHERE id = $1::uuid`,
        [BATCH_ID],
      );
      expect(batch.rows[0]).toEqual({
        inbound_qty: '100000',
        pending_execution_qty: String(pendingBefore + 100),
      });
      const flows = await test.database.query(
        `SELECT id FROM inventory_flow WHERE source_doc_id = $1::uuid`,
        [created.id],
      );
      expect(flows.rows).toEqual([]);
    }
  });

  it('试点5：完成与成品发运共用精确成本口径，先精确求和再最终舍入，费用/全损耗/成品单价一致', async () => {
    const insertFracBatch = async (id: string, batchNo: string): Promise<void> => {
      await test.database.query(
        `INSERT INTO inventory_batch
           (id, tenant_id, company_id, product_id, batch_no, locked_unit_cost,
            inbound_qty, referenced_qty, in_transit_qty, pending_execution_qty, custodian_id)
         VALUES ($1, $2, $3, $4, $5, '10.000001', '100', '0', '0', '0', $6)`,
        [id, DEMO_IDS.tenantId, DEMO_IDS.companyId, PRODUCT_ID, batchNo, DEMO_IDS.ownerEmployeeId],
      );
    };
    const fee = { feeName: '加工费', qty: '1', unitPrice: '2', amount: '2' };
    const materialLines = (b1: string, b2: string) => [
      { batchId: b1, qty: '0.500000' },
      { batchId: b2, qty: '0.500000' },
    ];

    const completeB1 = '01900000-0000-7000-8000-000000001141';
    const completeB2 = '01900000-0000-7000-8000-000000001142';
    await insertFracBatch(completeB1, 'B-FRAC-COMPLETE-1');
    await insertFracBatch(completeB2, 'B-FRAC-COMPLETE-2');
    const completedOrder = await createOne({
      materialBatchIds: materialLines(completeB1, completeB2),
      inputQty: '1',
      lossQty: '0',
      fees: [fee],
    });
    const completed = await completeProcessingOrder(
      writeCtx({}, {
        params: { id: completedOrder.id },
        headers: { 'if-match': '"1"' },
        body: { lossQty: '0' },
      }).ctx,
    );
    expect(completed.outputBatch).toMatchObject({ qty: '1', lockedUnitCost: '12.000001' });
    const completeSnapshot = await test.database.query<{
      material_cost_amount: string;
      loss_amount: string;
      partial_loss_amount: string;
    }>(
      `SELECT trim_scale(material_cost_amount) AS material_cost_amount,
              trim_scale(loss_amount) AS loss_amount,
              trim_scale(partial_loss_amount) AS partial_loss_amount
         FROM processing_order WHERE id = $1::uuid`,
      [completedOrder.id],
    );
    expect(completeSnapshot.rows[0]).toEqual({
      material_cost_amount: '10.000001',
      loss_amount: '0',
      partial_loss_amount: '0',
    });

    const shipB1 = '01900000-0000-7000-8000-000000001143';
    const shipB2 = '01900000-0000-7000-8000-000000001144';
    await insertFracBatch(shipB1, 'B-FRAC-SHIP-1');
    await insertFracBatch(shipB2, 'B-FRAC-SHIP-2');
    const shipOrder = await createOne({
      materialBatchIds: materialLines(shipB1, shipB2),
      inputQty: '1',
      lossQty: '0',
      fees: [fee],
    });
    const shipped = await ship(shipOrder.id, {
      transitStage: 'finished',
      transitTo: 'warehouse',
      lossQty: '0',
      custodianId: DEMO_IDS.ownerEmployeeId,
    });
    const shipDetail = (await getProcessingOrder(
      readCtx({}, { params: { id: shipOrder.id } }),
    )) as ProcessingOrderDetail;
    const shipSnapshot = await test.database.query<{
      material_cost_amount: string;
      loss_amount: string;
      partial_loss_amount: string;
    }>(
      `SELECT trim_scale(material_cost_amount) AS material_cost_amount,
              trim_scale(loss_amount) AS loss_amount,
              trim_scale(partial_loss_amount) AS partial_loss_amount
         FROM processing_order WHERE id = $1::uuid`,
      [shipOrder.id],
    );
    expect(shipSnapshot.rows[0]).toEqual(completeSnapshot.rows[0]);
    expect(shipped.status).toBe('在途');
    const shipOutput = await test.database.query<{
      locked_unit_cost: string;
      inbound_qty: string;
    }>(
      `SELECT trim_scale(locked_unit_cost) AS locked_unit_cost,
              trim_scale(inbound_qty) AS inbound_qty
         FROM inventory_batch WHERE id = $1::uuid`,
      [shipDetail.outputBatchId],
    );
    expect(shipOutput.rows[0]).toEqual({ locked_unit_cost: '12.000001', inbound_qty: '1' });

    // 部分损耗：6.0000005 最终四舍五入到 6.000001；成品单价按精确成本算。
    const lossB1 = '01900000-0000-7000-8000-000000001145';
    const lossB2 = '01900000-0000-7000-8000-000000001146';
    await insertFracBatch(lossB1, 'B-FRAC-LOSS-1');
    await insertFracBatch(lossB2, 'B-FRAC-LOSS-2');
    const lossOrder = await createOne({
      materialBatchIds: materialLines(lossB1, lossB2),
      inputQty: '1',
      lossQty: '0.5',
      fees: [fee],
    });
    const lossShipped = await ship(lossOrder.id, {
      transitStage: 'finished',
      transitTo: 'warehouse',
      lossQty: '0.5',
      custodianId: DEMO_IDS.ownerEmployeeId,
    });
    expect(lossShipped.status).toBe('在途');
    const lossDetail = (await getProcessingOrder(
      readCtx({}, { params: { id: lossOrder.id } }),
    )) as ProcessingOrderDetail;
    const lossSnapshot = await test.database.query<{ loss_amount: string }>(
      `SELECT trim_scale(loss_amount) AS loss_amount
         FROM processing_order WHERE id = $1::uuid`,
      [lossOrder.id],
    );
    expect(lossSnapshot.rows[0]?.loss_amount).toBe('6.000001');
    const lossOutput = await test.database.query<{ locked_unit_cost: string }>(
      `SELECT trim_scale(locked_unit_cost) AS locked_unit_cost
         FROM inventory_batch WHERE id = $1::uuid`,
      [lossDetail.outputBatchId],
    );
    expect(lossOutput.rows[0]?.locked_unit_cost).toBe('24.000002');

    const fullB1 = '01900000-0000-7000-8000-000000001147';
    const fullB2 = '01900000-0000-7000-8000-000000001148';
    await insertFracBatch(fullB1, 'B-FRAC-FULL-1');
    await insertFracBatch(fullB2, 'B-FRAC-FULL-2');
    const fullOrder = await createOne({
      materialBatchIds: materialLines(fullB1, fullB2),
      inputQty: '1',
      lossQty: '1',
      fees: [fee],
    });
    const full = await completeProcessingOrder(
      writeCtx({}, {
        params: { id: fullOrder.id },
        headers: { 'if-match': '"1"' },
        body: { lossQty: '1', confirmFullLoss: true },
      }).ctx,
    );
    expect(full.outputBatch).toBeNull();
    const fullSnapshot = await test.database.query<{
      material_cost_amount: string;
      loss_amount: string;
    }>(
      `SELECT trim_scale(material_cost_amount) AS material_cost_amount,
              trim_scale(loss_amount) AS loss_amount
         FROM processing_order WHERE id = $1::uuid`,
      [fullOrder.id],
    );
    expect(fullSnapshot.rows[0]).toEqual({
      material_cost_amount: '10.000001',
      loss_amount: '12.000001',
    });
  });

  it('试点6：materials 撤销保留预填预期损耗/可售量（4/96、0/100、null/null），finished 撤销仍清产出与快照', async () => {
    for (const expected of [
      { lossQty: '4', sellableQty: '96' },
      { lossQty: '0', sellableQty: '100' },
      { lossQty: null, sellableQty: null },
    ]) {
      const created = await createOne({
        lossQty: expected.lossQty,
      });
      expect(created.lossQty).toBe(expected.lossQty);
      expect(created.sellableQty).toBe(expected.sellableQty);
      await ship(created.id, { transitStage: 'materials' });
      const revoked = await revoke(created.id, 2);
      expect(revoked).toMatchObject({
        status: '进行中',
        version: 3,
        lossQty: expected.lossQty,
        sellableQty: expected.sellableQty,
      });
      const row = await test.database.query<{
        loss_qty: string | null;
        sellable_qty: string | null;
      }>(
        `SELECT trim_scale(loss_qty) AS loss_qty,
                trim_scale(sellable_qty) AS sellable_qty
           FROM processing_order WHERE id = $1::uuid`,
        [created.id],
      );
      expect(row.rows[0]).toEqual({
        loss_qty: expected.lossQty,
        sellable_qty: expected.sellableQty,
      });
    }

    const pendingBeforeFinished = Number(
      (
        await test.database.query<{ pending: string }>(
          `SELECT trim_scale(pending_execution_qty) AS pending
             FROM inventory_batch WHERE id = $1::uuid`,
          [BATCH_ID],
        )
      ).rows[0]?.pending,
    );
    const finished = await createOne({ lossQty: '4' });
    const shipped = await ship(finished.id, {
      transitStage: 'finished',
      transitTo: 'warehouse',
      lossQty: '10',
      custodianId: DEMO_IDS.ownerEmployeeId,
    });
    expect(shipped.status).toBe('在途');
    const beforeRevoke = (await getProcessingOrder(
      readCtx({}, { params: { id: finished.id } }),
    )) as ProcessingOrderDetail;
    expect(beforeRevoke.outputBatchId).not.toBeNull();
    const revokedFinished = await revoke(finished.id, 2);
    expect(revokedFinished).toMatchObject({
      status: '进行中',
      version: 3,
      lossQty: null,
      sellableQty: null,
    });
    const detail = (await getProcessingOrder(
      readCtx({}, { params: { id: finished.id } }),
    )) as ProcessingOrderDetail;
    expect(detail.outputBatchId).toBeNull();
    expect(detail.lossRecord).toBeNull();
    const snapshot = await test.database.query<{
      material_cost_amount: string | null;
      loss_amount: string | null;
      partial_loss_amount: string | null;
    }>(
      `SELECT trim_scale(material_cost_amount) AS material_cost_amount,
              trim_scale(loss_amount) AS loss_amount,
              trim_scale(partial_loss_amount) AS partial_loss_amount
         FROM processing_order WHERE id = $1::uuid`,
      [finished.id],
    );
    expect(snapshot.rows[0]).toEqual({
      material_cost_amount: null,
      loss_amount: null,
      partial_loss_amount: null,
    });
    const material = await test.database.query<{
      inbound_qty: string;
      pending_execution_qty: string;
    }>(
      `SELECT trim_scale(inbound_qty) AS inbound_qty,
              trim_scale(pending_execution_qty) AS pending_execution_qty
         FROM inventory_batch WHERE id = $1::uuid`,
      [BATCH_ID],
    );
    expect(material.rows[0]).toEqual({
      inbound_qty: '100000',
      pending_execution_qty: String(pendingBeforeFinished + 100),
    });

    // 验收仍允许实盘 0 覆盖建单预填的预期损耗 4。
    const zeroLoss = await createOne({ lossQty: '4' });
    const completed = await completeProcessingOrder(
      writeCtx({}, {
        params: { id: zeroLoss.id },
        headers: { 'if-match': '"1"' },
        body: { lossQty: '0' },
      }).ctx,
    );
    expect(completed).toMatchObject({ status: '已完成', lossQty: '0', sellableQty: '100' });
  });

  it('试点4：同批次多加工厂分别记实际持有；甲/乙各发100、撤乙后甲100仍可查，完成只扣甲', async () => {
    await test.database.query(
      `UPDATE inventory_batch SET inbound_qty = 300 WHERE id = $1::uuid`,
      [BATCH_ID],
    );
    const orderA1 = await createOne({
      processorId: PROCESSOR_ID,
      materialBatchIds: [{ batchId: BATCH_ID, qty: '100.000000' }],
      inputQty: '100',
    });
    const orderA2 = await createOne({
      processorId: PROCESSOR_ID,
      materialBatchIds: [{ batchId: BATCH_ID, qty: '50.000000' }],
      inputQty: '50',
    });
    const orderB = await createOne({
      processorId: PROCESSOR_3_ID,
      materialBatchIds: [{ batchId: BATCH_ID, qty: '100.000000' }],
      inputQty: '100',
    });
    await ship(orderA1.id, { transitStage: 'materials' });
    await ship(orderA2.id, { transitStage: 'materials' });
    await ship(orderB.id, { transitStage: 'materials' });

    const positiveHoldings = async () =>
      (
        await test.database.query<{ processor_id: string; qty: string }>(
          `SELECT processor_id::text AS processor_id, trim_scale(qty) AS qty
             FROM inventory_batch_processor_holding
            WHERE batch_id = $1::uuid AND qty > 0::amount
            ORDER BY processor_id`,
          [BATCH_ID],
        )
      ).rows;
    const batchState = async () =>
      (
        await test.database.query<{
          inbound_qty: string;
          in_transit_qty: string;
          outbound_transit_qty: string;
          pending_execution_qty: string;
          available_qty: string;
          held_by_processor_id: string | null;
        }>(
          `SELECT trim_scale(inbound_qty) AS inbound_qty,
                  trim_scale(in_transit_qty) AS in_transit_qty,
                  trim_scale(outbound_transit_qty) AS outbound_transit_qty,
                  trim_scale(pending_execution_qty) AS pending_execution_qty,
                  trim_scale(available_qty) AS available_qty,
                  held_by_processor_id::text AS held_by_processor_id
             FROM inventory_batch WHERE id = $1::uuid`,
          [BATCH_ID],
        )
      ).rows[0];

    // 同一加工厂两张单先聚合为甲 150；乙为另一家独立记 100，不再互相覆盖。
    expect(await positiveHoldings()).toEqual([
      { processor_id: PROCESSOR_ID, qty: '150' },
      { processor_id: PROCESSOR_3_ID, qty: '100' },
    ]);
    expect(await batchState()).toEqual({
      inbound_qty: '300',
      in_transit_qty: '250',
      outbound_transit_qty: '250',
      pending_execution_qty: '0',
      available_qty: '50',
      held_by_processor_id: null,
    });

    // 撤销乙：只释放乙的 100，甲 150 保留并可回查。
    const revokedB = await revoke(orderB.id, 2);
    expect(revokedB.status).toBe('进行中');
    expect(await positiveHoldings()).toEqual([
      { processor_id: PROCESSOR_ID, qty: '150' },
    ]);
    expect(await batchState()).toEqual({
      inbound_qty: '300',
      in_transit_qty: '150',
      outbound_transit_qty: '150',
      pending_execution_qty: '100',
      available_qty: '50',
      held_by_processor_id: PROCESSOR_ID,
    });

    // 甲到货后完成第一张 100：只扣减甲的持有，乙的撤销不误伤甲。
    const receivedA1 = await receive(orderA1.id, 2);
    expect(receivedA1.status).toBe('进行中');
    expect(await positiveHoldings()).toEqual([
      { processor_id: PROCESSOR_ID, qty: '150' },
    ]);
    const completedA1 = await completeProcessingOrder(
      writeCtx({}, {
        params: { id: orderA1.id },
        headers: { 'if-match': '"3"' },
        body: { lossQty: '0' },
      }).ctx,
    );
    expect(completedA1).toMatchObject({ status: '已完成', sellableQty: '100' });
    expect(await positiveHoldings()).toEqual([
      { processor_id: PROCESSOR_ID, qty: '50' },
    ]);
    expect(await batchState()).toEqual({
      inbound_qty: '200',
      in_transit_qty: '50',
      outbound_transit_qty: '50',
      pending_execution_qty: '100',
      available_qty: '50',
      held_by_processor_id: PROCESSOR_ID,
    });

    // 甲第二张单仍 50 在途，可继续到货/完成；库存页查询字段由 inventory 详情用例覆盖。
    const receivedA2 = await receive(orderA2.id, 2);
    expect(receivedA2.status).toBe('进行中');
    expect(await positiveHoldings()).toEqual([
      { processor_id: PROCESSOR_ID, qty: '50' },
    ]);
  });

  it('补修阻塞1：同批同厂在途单的持有不被另一单未发料直接完成扣掉，仍可撤销发货', async () => {
    const orderA = await createOne();
    await ship(orderA.id, { transitStage: 'materials' });
    expect(await positiveHoldings()).toEqual([
      { processor_id: PROCESSOR_ID, qty: '100' },
    ]);

    const orderB = await createOne();
    const completedB = await completeProcessingOrder(
      writeCtx({}, {
        params: { id: orderB.id },
        headers: { 'if-match': '"1"' },
        body: { lossQty: '0' },
      }).ctx,
    );
    expect(completedB.status).toBe('已完成');
    expect(await positiveHoldings()).toEqual([
      { processor_id: PROCESSOR_ID, qty: '100' },
    ]);
    expect(await batchSnapshot()).toEqual({
      inbound_qty: '99900',
      in_transit_qty: '100',
      outbound_transit_qty: '100',
      pending_execution_qty: '0',
      available_qty: '99800',
      held_by_processor_id: PROCESSOR_ID,
    });

    const revokedA = await revoke(orderA.id, 2);
    expect(revokedA).toMatchObject({ status: '进行中', version: 3 });
    expect(await positiveHoldings()).toEqual([]);
    expect(await batchSnapshot()).toEqual({
      inbound_qty: '99900',
      in_transit_qty: '0',
      outbound_transit_qty: '0',
      pending_execution_qty: '100',
      available_qty: '99800',
      held_by_processor_id: null,
    });
  });

  it('补修阻塞2：材料到厂后同单再次发同一份料明确冲突且无任何副作用', async () => {
    const created = await createOne();
    await ship(created.id, { transitStage: 'materials' });
    await receive(created.id, 2);
    expect(await positiveHoldings()).toEqual([
      { processor_id: PROCESSOR_ID, qty: '100' },
    ]);
    const flowsBefore = await test.database.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM inventory_flow
        WHERE tenant_id = $1 AND source_doc_type = 'B' AND source_doc_id = $2::uuid`,
      [DEMO_IDS.tenantId, created.id],
    );

    await expect(
      ship(created.id, { transitStage: 'materials' }, 3),
    ).rejects.toMatchObject({
      code: 'STATE_CONFLICT',
      details: { reason: 'MATERIALS_ALREADY_AT_PROCESSOR' },
    });

    const order = await test.database.query<{ status: string; version: number }>(
      `SELECT status, version FROM processing_order WHERE id = $1::uuid`,
      [created.id],
    );
    expect(order.rows[0]).toEqual({ status: '进行中', version: 3 });
    expect(await positiveHoldings()).toEqual([
      { processor_id: PROCESSOR_ID, qty: '100' },
    ]);
    expect(await batchSnapshot()).toEqual({
      inbound_qty: '100000',
      in_transit_qty: '0',
      outbound_transit_qty: '0',
      pending_execution_qty: '100',
      available_qty: '99900',
      held_by_processor_id: PROCESSOR_ID,
    });
    const flowsAfter = await test.database.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM inventory_flow
        WHERE tenant_id = $1 AND source_doc_type = 'B' AND source_doc_id = $2::uuid`,
      [DEMO_IDS.tenantId, created.id],
    );
    expect(flowsAfter.rows[0]?.count).toBe(flowsBefore.rows[0]?.count);
  });

  it('补修回归：材料撤销后允许重新发料，持有回到一份而不是累加', async () => {
    const created = await createOne();
    await ship(created.id, { transitStage: 'materials' });
    await revoke(created.id, 2);
    expect(await positiveHoldings()).toEqual([]);

    const reshipped = await ship(created.id, { transitStage: 'materials' }, 3);
    expect(reshipped).toMatchObject({ status: '在途', version: 4 });
    expect(await positiveHoldings()).toEqual([
      { processor_id: PROCESSOR_ID, qty: '100' },
    ]);
    expect(await batchSnapshot()).toEqual({
      inbound_qty: '100000',
      in_transit_qty: '100',
      outbound_transit_qty: '100',
      pending_execution_qty: '0',
      available_qty: '99900',
      held_by_processor_id: PROCESSOR_ID,
    });
  });

  it('补修回归：未发料的成品直发与撤销既不扣也不加其他单的持有，也不误加本单持有', async () => {
    const orderA = await createOne();
    await ship(orderA.id, { transitStage: 'materials' });
    const orderB = await createOne();

    const shippedB = await ship(orderB.id, {
      transitStage: 'finished',
      transitTo: 'warehouse',
      lossQty: '0',
      custodianId: DEMO_IDS.ownerEmployeeId,
    });
    expect(shippedB).toMatchObject({ status: '在途', transitStage: 'finished' });
    expect(await positiveHoldings()).toEqual([
      { processor_id: PROCESSOR_ID, qty: '100' },
    ]);
    expect(await batchSnapshot()).toEqual({
      inbound_qty: '99900',
      in_transit_qty: '100',
      outbound_transit_qty: '100',
      pending_execution_qty: '0',
      available_qty: '99800',
      held_by_processor_id: PROCESSOR_ID,
    });

    const revokedB = await revoke(orderB.id, 2);
    expect(revokedB).toMatchObject({ status: '进行中', version: 3 });
    expect(await positiveHoldings()).toEqual([
      { processor_id: PROCESSOR_ID, qty: '100' },
    ]);
    expect(await batchSnapshot()).toEqual({
      inbound_qty: '100000',
      in_transit_qty: '100',
      outbound_transit_qty: '100',
      pending_execution_qty: '100',
      available_qty: '99800',
      held_by_processor_id: PROCESSOR_ID,
    });
  });

  it('补修回归：已到厂成品发运只扣本单到厂持有，撤销只恢复实际已扣持有', async () => {
    const orderA = await createOne();
    await ship(orderA.id, { transitStage: 'materials' });
    const orderB = await createOne();
    await ship(orderB.id, { transitStage: 'materials' });
    expect(await positiveHoldings()).toEqual([
      { processor_id: PROCESSOR_ID, qty: '200' },
    ]);
    await receive(orderB.id, 2);

    const shippedB = await ship(orderB.id, {
      transitStage: 'finished',
      transitTo: 'warehouse',
      lossQty: '0',
      custodianId: DEMO_IDS.ownerEmployeeId,
    }, 3);
    expect(shippedB).toMatchObject({ status: '在途', transitStage: 'finished' });
    expect(await positiveHoldings()).toEqual([
      { processor_id: PROCESSOR_ID, qty: '100' },
    ]);

    const revokedB = await revoke(orderB.id, 4);
    expect(revokedB).toMatchObject({ status: '进行中', version: 5 });
    expect(await positiveHoldings()).toEqual([
      { processor_id: PROCESSOR_ID, qty: '200' },
    ]);
  });

  it('补修回归：同厂多单、跨厂并存、未发料完成与撤销互不挪用', async () => {
    const orderP1 = await createOne({ processorId: PROCESSOR_ID });
    await ship(orderP1.id, { transitStage: 'materials' });
    const orderP3 = await createOne({ processorId: PROCESSOR_3_ID });
    await ship(orderP3.id, { transitStage: 'materials' });
    expect(await positiveHoldings()).toEqual([
      { processor_id: PROCESSOR_ID, qty: '100' },
      { processor_id: PROCESSOR_3_ID, qty: '100' },
    ]);

    const pendingP1 = await createOne({ processorId: PROCESSOR_ID });
    await completeProcessingOrder(
      writeCtx({}, {
        params: { id: pendingP1.id },
        headers: { 'if-match': '"1"' },
        body: { lossQty: '0' },
      }).ctx,
    );
    expect(await positiveHoldings()).toEqual([
      { processor_id: PROCESSOR_ID, qty: '100' },
      { processor_id: PROCESSOR_3_ID, qty: '100' },
    ]);

    await revoke(orderP1.id, 2);
    expect(await positiveHoldings()).toEqual([
      { processor_id: PROCESSOR_3_ID, qty: '100' },
    ]);
    await revoke(orderP3.id, 2);
    expect(await positiveHoldings()).toEqual([]);
  });

  it('补修回归：到厂后修改材料批次释放旧批持有并保留实际持有，不产生残留', async () => {
    const created = await createOne();
    await ship(created.id, { transitStage: 'materials' });
    await receive(created.id, 2);
    expect(await positiveHoldings()).toEqual([
      { processor_id: PROCESSOR_ID, qty: '100' },
    ]);

    const updated = await updateProcessingOrder(
      writeCtx({}, {
        params: { id: created.id },
        headers: { 'if-match': '"3"' },
        body: { materialBatchIds: [{ batchId: BATCH_2_ID, qty: '100.000000' }] },
      }).ctx,
    );
    expect(updated).toMatchObject({ version: 4, inputQty: '100' });
    expect(await positiveHoldings(BATCH_ID)).toEqual([]);
    expect(await positiveHoldings(BATCH_2_ID)).toEqual([]);
    expect(await batchSnapshot(BATCH_ID)).toEqual({
      inbound_qty: '100000',
      in_transit_qty: '0',
      outbound_transit_qty: '0',
      pending_execution_qty: '0',
      available_qty: '100000',
      held_by_processor_id: null,
    });
    expect(await batchSnapshot(BATCH_2_ID)).toEqual({
      inbound_qty: '100000',
      in_transit_qty: '0',
      outbound_transit_qty: '0',
      pending_execution_qty: '100',
      available_qty: '99900',
      held_by_processor_id: null,
    });

    const completed = await completeProcessingOrder(
      writeCtx({}, {
        params: { id: created.id },
        headers: { 'if-match': '"4"' },
        body: { lossQty: '0' },
      }).ctx,
    );
    expect(completed.status).toBe('已完成');
    expect(await positiveHoldings(BATCH_ID)).toEqual([]);
    expect(await positiveHoldings(BATCH_2_ID)).toEqual([]);
  });

  it('补修回归：到厂后减少材料数量同步释放多出的持有，完成不留下残持', async () => {
    const created = await createOne();
    await ship(created.id, { transitStage: 'materials' });
    await receive(created.id, 2);

    const updated = await updateProcessingOrder(
      writeCtx({}, {
        params: { id: created.id },
        headers: { 'if-match': '"3"' },
        body: {
          materialBatchIds: [{ batchId: BATCH_ID, qty: '50.000000' }],
          inputQty: '50',
        },
      }).ctx,
    );
    expect(updated).toMatchObject({ version: 4, inputQty: '50' });
    expect(await positiveHoldings()).toEqual([
      { processor_id: PROCESSOR_ID, qty: '50' },
    ]);
    expect((await batchSnapshot())?.pending_execution_qty).toBe('50');

    const completed = await completeProcessingOrder(
      writeCtx({}, {
        params: { id: created.id },
        headers: { 'if-match': '"4"' },
        body: { lossQty: '0' },
      }).ctx,
    );
    expect(completed.status).toBe('已完成');
    expect(await positiveHoldings()).toEqual([]);
    expect(await batchSnapshot()).toMatchObject({
      inbound_qty: '99950',
      pending_execution_qty: '0',
      held_by_processor_id: null,
    });
  });

  it('补修回归：到厂后增加材料数量保留实际持有，成品发运与撤销都不把未发的算成厂内', async () => {
    const created = await createOne();
    await ship(created.id, { transitStage: 'materials' });
    await receive(created.id, 2);

    const updated = await updateProcessingOrder(
      writeCtx({}, {
        params: { id: created.id },
        headers: { 'if-match': '"3"' },
        body: {
          materialBatchIds: [{ batchId: BATCH_ID, qty: '150.000000' }],
          inputQty: '150',
        },
      }).ctx,
    );
    expect(updated).toMatchObject({ version: 4, inputQty: '150' });
    expect(await positiveHoldings()).toEqual([
      { processor_id: PROCESSOR_ID, qty: '100' },
    ]);
    expect((await batchSnapshot())?.pending_execution_qty).toBe('150');

    await expect(
      ship(created.id, { transitStage: 'materials' }, 4),
    ).rejects.toMatchObject({
      code: 'STATE_CONFLICT',
      details: { reason: 'MATERIALS_ALREADY_AT_PROCESSOR' },
    });

    const shipped = await ship(created.id, {
      transitStage: 'finished',
      transitTo: 'warehouse',
      lossQty: '0',
      custodianId: DEMO_IDS.ownerEmployeeId,
    }, 4);
    expect(shipped).toMatchObject({ status: '在途', transitStage: 'finished' });
    expect(await positiveHoldings()).toEqual([]);

    const revoked = await revoke(created.id, 5);
    expect(revoked).toMatchObject({ status: '进行中', version: 6 });
    // 只有实际到厂的 100 恢复为持有；未发的 50 仍只是待执行占用。
    expect(await positiveHoldings()).toEqual([
      { processor_id: PROCESSOR_ID, qty: '100' },
    ]);
    expect(await batchSnapshot()).toMatchObject({
      inbound_qty: '100000',
      pending_execution_qty: '150',
      held_by_processor_id: PROCESSOR_ID,
    });

    const completed = await completeProcessingOrder(
      writeCtx({}, {
        params: { id: created.id },
        headers: { 'if-match': '"6"' },
        body: { lossQty: '0' },
      }).ctx,
    );
    expect(completed.status).toBe('已完成');
    expect(await positiveHoldings()).toEqual([]);
    expect(await batchSnapshot()).toMatchObject({
      inbound_qty: '99850',
      pending_execution_qty: '0',
      held_by_processor_id: null,
    });
  });

  it('补修回归：到厂后换厂把本单持有迁到新厂，旧厂无残留，完成只扣新厂', async () => {
    const created = await createOne();
    await ship(created.id, { transitStage: 'materials' });
    await receive(created.id, 2);

    const updated = await updateProcessingOrder(
      writeCtx({}, {
        params: { id: created.id },
        headers: { 'if-match': '"3"' },
        body: { processorId: PROCESSOR_3_ID },
      }).ctx,
    );
    expect(updated).toMatchObject({ version: 4, processorId: PROCESSOR_3_ID });
    expect(await positiveHoldings()).toEqual([
      { processor_id: PROCESSOR_3_ID, qty: '100' },
    ]);
    expect((await batchSnapshot())?.held_by_processor_id).toBe(PROCESSOR_3_ID);

    const completed = await completeProcessingOrder(
      writeCtx({}, {
        params: { id: created.id },
        headers: { 'if-match': '"4"' },
        body: { lossQty: '0' },
      }).ctx,
    );
    expect(completed.status).toBe('已完成');
    expect(await positiveHoldings()).toEqual([]);
    expect((await batchSnapshot())?.held_by_processor_id).toBeNull();
  });

  it('补修回归：到厂后取消加工单释放本单持有与占用，不留残持', async () => {
    const created = await createOne();
    await ship(created.id, { transitStage: 'materials' });
    await receive(created.id, 2);
    expect(await positiveHoldings()).toEqual([
      { processor_id: PROCESSOR_ID, qty: '100' },
    ]);

    const { ctx } = writeCtx({}, {
      params: { id: created.id },
      headers: { 'if-match': '"3"' },
    });
    const cancelled = await cancelProcessingOrder(ctx);
    expect(cancelled).toMatchObject({ status: '已取消', version: 4 });
    expect(await positiveHoldings()).toEqual([]);
    expect(await batchSnapshot()).toEqual({
      inbound_qty: '100000',
      in_transit_qty: '0',
      outbound_transit_qty: '0',
      pending_execution_qty: '0',
      available_qty: '100000',
      held_by_processor_id: null,
    });
  });

  it('补修回归：采购直发持有被同厂B直接完成按实际消耗扣减，重复发料冲突且无副作用', async () => {
    const direct = await createDirectPurchaseBatch('100');
    expect(await positiveHoldings(direct.batchId)).toEqual([
      { processor_id: PROCESSOR_ID, qty: '100' },
    ]);
    expect(await batchSnapshot(direct.batchId)).toEqual({
      inbound_qty: '100',
      in_transit_qty: '0',
      outbound_transit_qty: '0',
      pending_execution_qty: '0',
      available_qty: '100',
      held_by_processor_id: PROCESSOR_ID,
    });

    const created = await createOne({
      materialBatchIds: [{ batchId: direct.batchId, qty: '100.000000' }],
      inputQty: '100',
    });
    expect(await batchSnapshot(direct.batchId)).toMatchObject({
      inbound_qty: '100',
      pending_execution_qty: '100',
      available_qty: '0',
      held_by_processor_id: PROCESSOR_ID,
    });

    await expect(
      ship(created.id, { transitStage: 'materials' }),
    ).rejects.toMatchObject({
      code: 'STATE_CONFLICT',
      details: { reason: 'MATERIALS_ALREADY_AT_PROCESSOR' },
    });
    expect(await positiveHoldings(direct.batchId)).toEqual([
      { processor_id: PROCESSOR_ID, qty: '100' },
    ]);
    expect(await batchSnapshot(direct.batchId)).toEqual({
      inbound_qty: '100',
      in_transit_qty: '0',
      outbound_transit_qty: '0',
      pending_execution_qty: '100',
      available_qty: '0',
      held_by_processor_id: PROCESSOR_ID,
    });
    expect(await holdingSource(direct.batchId, 'A', direct.sourceDocId)).toEqual({
      qty: '100',
      consumed_qty: '0',
    });
    const unchanged = await test.database.query<{
      status: string;
      version: number;
    }>(
      `SELECT status, version FROM processing_order WHERE id = $1::uuid`,
      [created.id],
    );
    expect(unchanged.rows[0]).toEqual({ status: '进行中', version: 1 });

    const completed = await completeProcessingOrder(
      writeCtx({}, {
        params: { id: created.id },
        headers: { 'if-match': '"1"' },
        body: { lossQty: '0' },
      }).ctx,
    );
    expect(completed.status).toBe('已完成');
    expect(await positiveHoldings(direct.batchId)).toEqual([]);
    expect(await holdingSource(direct.batchId, 'A', direct.sourceDocId)).toEqual({
      qty: '100',
      consumed_qty: '100',
    });
    expect(await batchSnapshot(direct.batchId)).toEqual({
      inbound_qty: '0',
      in_transit_qty: '0',
      outbound_transit_qty: '0',
      pending_execution_qty: '0',
      available_qty: '0',
      held_by_processor_id: null,
    });
  });

  it('补修回归：采购直发持有分两单部分消耗时逐单扣减且库存与持有同步', async () => {
    const direct = await createDirectPurchaseBatch('100');
    const first = await createOne({
      materialBatchIds: [{ batchId: direct.batchId, qty: '60.000000' }],
      inputQty: '60',
    });
    const firstCompleted = await completeProcessingOrder(
      writeCtx({}, {
        params: { id: first.id },
        headers: { 'if-match': '"1"' },
        body: { lossQty: '0' },
      }).ctx,
    );
    expect(firstCompleted.status).toBe('已完成');
    expect(await positiveHoldings(direct.batchId)).toEqual([
      { processor_id: PROCESSOR_ID, qty: '40' },
    ]);
    expect(await holdingSource(direct.batchId, 'A', direct.sourceDocId)).toEqual({
      qty: '100',
      consumed_qty: '60',
    });
    expect(await batchSnapshot(direct.batchId)).toEqual({
      inbound_qty: '40',
      in_transit_qty: '0',
      outbound_transit_qty: '0',
      pending_execution_qty: '0',
      available_qty: '40',
      held_by_processor_id: PROCESSOR_ID,
    });

    const second = await createOne({
      materialBatchIds: [{ batchId: direct.batchId, qty: '40.000000' }],
      inputQty: '40',
    });
    const secondCompleted = await completeProcessingOrder(
      writeCtx({}, {
        params: { id: second.id },
        headers: { 'if-match': '"1"' },
        body: { lossQty: '0' },
      }).ctx,
    );
    expect(secondCompleted.status).toBe('已完成');
    expect(await positiveHoldings(direct.batchId)).toEqual([]);
    expect(await holdingSource(direct.batchId, 'A', direct.sourceDocId)).toEqual({
      qty: '100',
      consumed_qty: '100',
    });
    expect(await batchSnapshot(direct.batchId)).toEqual({
      inbound_qty: '0',
      in_transit_qty: '0',
      outbound_transit_qty: '0',
      pending_execution_qty: '0',
      available_qty: '0',
      held_by_processor_id: null,
    });
  });

  it('补修回归：采购直发持有在finished发运撤销和重试中严格按本单实际消耗进退', async () => {
    const direct = await createDirectPurchaseBatch('100');
    const created = await createOne({
      materialBatchIds: [{ batchId: direct.batchId, qty: '100.000000' }],
      inputQty: '100',
    });
    const finishedBody = {
      transitStage: 'finished',
      transitTo: 'warehouse',
      lossQty: '0',
      custodianId: DEMO_IDS.ownerEmployeeId,
    };

    const shipped = await ship(created.id, finishedBody, 1);
    expect(shipped).toMatchObject({ status: '在途', version: 2 });
    expect(await positiveHoldings(direct.batchId)).toEqual([]);
    expect(await holdingSource(direct.batchId, 'A', direct.sourceDocId)).toEqual({
      qty: '100',
      consumed_qty: '100',
    });
    expect(await batchSnapshot(direct.batchId)).toEqual({
      inbound_qty: '0',
      in_transit_qty: '0',
      outbound_transit_qty: '0',
      pending_execution_qty: '0',
      available_qty: '0',
      held_by_processor_id: null,
    });

    const revoked = await revoke(created.id, 2);
    expect(revoked).toMatchObject({ status: '进行中', version: 3 });
    expect(await positiveHoldings(direct.batchId)).toEqual([
      { processor_id: PROCESSOR_ID, qty: '100' },
    ]);
    expect(await holdingSource(direct.batchId, 'A', direct.sourceDocId)).toEqual({
      qty: '100',
      consumed_qty: '0',
    });
    expect(await batchSnapshot(direct.batchId)).toEqual({
      inbound_qty: '100',
      in_transit_qty: '0',
      outbound_transit_qty: '0',
      pending_execution_qty: '100',
      available_qty: '0',
      held_by_processor_id: PROCESSOR_ID,
    });

    const retried = await ship(created.id, finishedBody, 3);
    expect(retried).toMatchObject({ status: '在途', version: 4 });
    expect(await positiveHoldings(direct.batchId)).toEqual([]);
    expect(await holdingSource(direct.batchId, 'A', direct.sourceDocId)).toEqual({
      qty: '100',
      consumed_qty: '100',
    });

    const revokedAgain = await revoke(created.id, 4);
    expect(revokedAgain).toMatchObject({ status: '进行中', version: 5 });
    expect(await positiveHoldings(direct.batchId)).toEqual([
      { processor_id: PROCESSOR_ID, qty: '100' },
    ]);
    expect(await holdingSource(direct.batchId, 'A', direct.sourceDocId)).toEqual({
      qty: '100',
      consumed_qty: '0',
    });

    const completed = await completeProcessingOrder(
      writeCtx({}, {
        params: { id: created.id },
        headers: { 'if-match': '"5"' },
        body: { lossQty: '0' },
      }).ctx,
    );
    expect(completed.status).toBe('已完成');
    expect(await positiveHoldings(direct.batchId)).toEqual([]);
    expect(await holdingSource(direct.batchId, 'A', direct.sourceDocId)).toEqual({
      qty: '100',
      consumed_qty: '100',
    });
    expect(await batchSnapshot(direct.batchId)).toMatchObject({
      inbound_qty: '0',
      pending_execution_qty: '0',
      held_by_processor_id: null,
    });
  });

  it('补修回归：两单finished先后撤销时只恢复本单实际消耗的采购直发持有', async () => {
    const direct = await createDirectPurchaseBatch('100');
    const first = await createOne({
      materialBatchIds: [{ batchId: direct.batchId, qty: '60.000000' }],
      inputQty: '60',
    });
    const second = await createOne({
      materialBatchIds: [{ batchId: direct.batchId, qty: '40.000000' }],
      inputQty: '40',
    });
    const finishedBody = {
      transitStage: 'finished',
      transitTo: 'warehouse',
      lossQty: '0',
      custodianId: DEMO_IDS.ownerEmployeeId,
    };

    await ship(first.id, finishedBody, 1);
    await ship(second.id, finishedBody, 1);
    expect(await positiveHoldings(direct.batchId)).toEqual([]);
    expect(await holdingSource(direct.batchId, 'A', direct.sourceDocId)).toEqual({
      qty: '100',
      consumed_qty: '100',
    });

    const revokedFirst = await revoke(first.id, 2);
    expect(revokedFirst).toMatchObject({ status: '进行中', version: 3 });
    expect(await positiveHoldings(direct.batchId)).toEqual([
      { processor_id: PROCESSOR_ID, qty: '60' },
    ]);
    expect(await holdingSource(direct.batchId, 'A', direct.sourceDocId)).toEqual({
      qty: '100',
      consumed_qty: '40',
    });
    expect(await batchSnapshot(direct.batchId)).toEqual({
      inbound_qty: '60',
      in_transit_qty: '0',
      outbound_transit_qty: '0',
      pending_execution_qty: '60',
      available_qty: '0',
      held_by_processor_id: PROCESSOR_ID,
    });

    const revokedSecond = await revoke(second.id, 2);
    expect(revokedSecond).toMatchObject({ status: '进行中', version: 3 });
    expect(await positiveHoldings(direct.batchId)).toEqual([
      { processor_id: PROCESSOR_ID, qty: '100' },
    ]);
    expect(await holdingSource(direct.batchId, 'A', direct.sourceDocId)).toEqual({
      qty: '100',
      consumed_qty: '0',
    });
    expect(await batchSnapshot(direct.batchId)).toEqual({
      inbound_qty: '100',
      in_transit_qty: '0',
      outbound_transit_qty: '0',
      pending_execution_qty: '100',
      available_qty: '0',
      held_by_processor_id: PROCESSOR_ID,
    });
  });

  it('补修回归：采购直发持有与本单B持有并存时先扣本单B，只对不足部分扣A并按各自恢复', async () => {
    const direct = await createDirectPurchaseBatch('100');
    await test.database.query(
      `UPDATE inventory_batch SET inbound_qty = 150 WHERE id = $1::uuid`,
      [direct.batchId],
    );

    const created = await createOne({
      materialBatchIds: [{ batchId: direct.batchId, qty: '50.000000' }],
      inputQty: '50',
    });
    await ship(created.id, { transitStage: 'materials' });
    await receive(created.id, 2);
    const updated = await updateProcessingOrder(
      writeCtx({}, {
        params: { id: created.id },
        headers: { 'if-match': '"3"' },
        body: {
          materialBatchIds: [{ batchId: direct.batchId, qty: '100.000000' }],
          inputQty: '100',
        },
      }).ctx,
    );
    expect(updated).toMatchObject({ version: 4, inputQty: '100' });
    expect(await positiveHoldings(direct.batchId)).toEqual([
      { processor_id: PROCESSOR_ID, qty: '150' },
    ]);
    expect(await holdingSource(direct.batchId, 'A', direct.sourceDocId)).toEqual({
      qty: '100',
      consumed_qty: '0',
    });
    expect(await holdingSource(direct.batchId, 'B', created.id)).toEqual({
      qty: '50',
      consumed_qty: '0',
    });

    const shipped = await ship(created.id, {
      transitStage: 'finished',
      transitTo: 'warehouse',
      lossQty: '0',
      custodianId: DEMO_IDS.ownerEmployeeId,
    }, 4);
    expect(shipped).toMatchObject({ status: '在途', version: 5 });
    expect(await positiveHoldings(direct.batchId)).toEqual([
      { processor_id: PROCESSOR_ID, qty: '50' },
    ]);
    expect(await holdingSource(direct.batchId, 'A', direct.sourceDocId)).toEqual({
      qty: '100',
      consumed_qty: '50',
    });
    expect(await holdingSource(direct.batchId, 'B', created.id)).toEqual({
      qty: '50',
      consumed_qty: '50',
    });
    expect(await batchSnapshot(direct.batchId)).toEqual({
      inbound_qty: '50',
      in_transit_qty: '0',
      outbound_transit_qty: '0',
      pending_execution_qty: '0',
      available_qty: '50',
      held_by_processor_id: PROCESSOR_ID,
    });

    const revoked = await revoke(created.id, 5);
    expect(revoked).toMatchObject({ status: '进行中', version: 6 });
    expect(await positiveHoldings(direct.batchId)).toEqual([
      { processor_id: PROCESSOR_ID, qty: '150' },
    ]);
    expect(await holdingSource(direct.batchId, 'A', direct.sourceDocId)).toEqual({
      qty: '100',
      consumed_qty: '0',
    });
    expect(await holdingSource(direct.batchId, 'B', created.id)).toEqual({
      qty: '50',
      consumed_qty: '0',
    });

    const completed = await completeProcessingOrder(
      writeCtx({}, {
        params: { id: created.id },
        headers: { 'if-match': '"6"' },
        body: { lossQty: '0' },
      }).ctx,
    );
    expect(completed.status).toBe('已完成');
    expect(await positiveHoldings(direct.batchId)).toEqual([
      { processor_id: PROCESSOR_ID, qty: '50' },
    ]);
    expect(await holdingSource(direct.batchId, 'A', direct.sourceDocId)).toEqual({
      qty: '100',
      consumed_qty: '50',
    });
    expect(await holdingSource(direct.batchId, 'B', created.id)).toEqual({
      qty: '50',
      consumed_qty: '50',
    });
    expect(await batchSnapshot(direct.batchId)).toMatchObject({
      inbound_qty: '50',
      pending_execution_qty: '0',
      held_by_processor_id: PROCESSOR_ID,
    });
  });

  it('补修回归：采购直发持有在改料取消和异厂加工中不被误扣', async () => {
    const direct = await createDirectPurchaseBatch('100');

    const updatedOrder = await createOne({
      materialBatchIds: [{ batchId: direct.batchId, qty: '100.000000' }],
      inputQty: '100',
    });
    const updated = await updateProcessingOrder(
      writeCtx({}, {
        params: { id: updatedOrder.id },
        headers: { 'if-match': '"1"' },
        body: { materialBatchIds: [{ batchId: BATCH_2_ID, qty: '100.000000' }] },
      }).ctx,
    );
    expect(updated).toMatchObject({ version: 2 });
    expect(await positiveHoldings(direct.batchId)).toEqual([
      { processor_id: PROCESSOR_ID, qty: '100' },
    ]);
    expect(await holdingSource(direct.batchId, 'A', direct.sourceDocId)).toEqual({
      qty: '100',
      consumed_qty: '0',
    });
    expect(await batchSnapshot(direct.batchId)).toEqual({
      inbound_qty: '100',
      in_transit_qty: '0',
      outbound_transit_qty: '0',
      pending_execution_qty: '0',
      available_qty: '100',
      held_by_processor_id: PROCESSOR_ID,
    });

    const cancelOrder = await createOne({
      materialBatchIds: [{ batchId: direct.batchId, qty: '100.000000' }],
      inputQty: '100',
    });
    const cancelled = await cancelProcessingOrder(
      writeCtx({}, {
        params: { id: cancelOrder.id },
        headers: { 'if-match': '"1"' },
      }).ctx,
    );
    expect(cancelled).toMatchObject({ status: '已取消', version: 2 });
    expect(await positiveHoldings(direct.batchId)).toEqual([
      { processor_id: PROCESSOR_ID, qty: '100' },
    ]);
    expect(await batchSnapshot(direct.batchId)).toMatchObject({
      inbound_qty: '100',
      pending_execution_qty: '0',
      available_qty: '100',
      held_by_processor_id: PROCESSOR_ID,
    });

    const otherProcessorOrder = await createOne({
      processorId: PROCESSOR_3_ID,
      materialBatchIds: [{ batchId: direct.batchId, qty: '100.000000' }],
      inputQty: '100',
    });
    await expect(
      completeProcessingOrder(
        writeCtx({}, {
          params: { id: otherProcessorOrder.id },
          headers: { 'if-match': '"1"' },
          body: { lossQty: '0' },
        }).ctx,
      ),
    ).rejects.toMatchObject({
      code: 'STATE_CONFLICT',
      details: { reason: 'INSUFFICIENT_UNHELD_INVENTORY' },
    });
    expect(await positiveHoldings(direct.batchId)).toEqual([
      { processor_id: PROCESSOR_ID, qty: '100' },
    ]);
    expect(await holdingSource(direct.batchId, 'A', direct.sourceDocId)).toEqual({
      qty: '100',
      consumed_qty: '0',
    });
    expect(await batchSnapshot(direct.batchId)).toEqual({
      inbound_qty: '100',
      in_transit_qty: '0',
      outbound_transit_qty: '0',
      pending_execution_qty: '100',
      available_qty: '0',
      held_by_processor_id: PROCESSOR_ID,
    });
    expect(await orderState(otherProcessorOrder.id)).toEqual({
      status: '进行中',
      version: 1,
      transit_stage: null,
      output_batch_id: null,
      material_cost_amount: null,
    });
    expect(await allOrderFlows(otherProcessorOrder.id)).toEqual([]);
  });

  it('补修回归：异厂只能消耗未持有且未被占用的余量（直接完成刚好够与不足）', async () => {
    const direct = await createDirectPurchaseBatch('100');
    await test.database.query(
      `UPDATE inventory_batch SET inbound_qty = 150 WHERE id = $1::uuid`,
      [direct.batchId],
    );
    const placeholder = await createOne({
      processorId: PROCESSOR_ID,
      materialBatchIds: [{ batchId: direct.batchId, qty: '50.000000' }],
      inputQty: '50',
    });
    const blocked = await createOne({
      processorId: PROCESSOR_3_ID,
      materialBatchIds: [{ batchId: direct.batchId, qty: '50.000000' }],
      inputQty: '50',
    });
    await expect(
      completeProcessingOrder(
        writeCtx({}, {
          params: { id: blocked.id },
          headers: { 'if-match': '"1"' },
          body: { lossQty: '0' },
        }).ctx,
      ),
    ).rejects.toMatchObject({
      code: 'STATE_CONFLICT',
      details: { reason: 'INSUFFICIENT_UNHELD_INVENTORY' },
    });
    expect(await batchSnapshot(direct.batchId)).toEqual({
      inbound_qty: '150',
      in_transit_qty: '0',
      outbound_transit_qty: '0',
      pending_execution_qty: '100',
      available_qty: '50',
      held_by_processor_id: PROCESSOR_ID,
    });
    expect(await positiveHoldings(direct.batchId)).toEqual([
      { processor_id: PROCESSOR_ID, qty: '100' },
    ]);
    expect(await holdingSource(direct.batchId, 'A', direct.sourceDocId)).toEqual({
      qty: '100',
      consumed_qty: '0',
    });
    expect(await orderState(blocked.id)).toEqual({
      status: '进行中',
      version: 1,
      transit_stage: null,
      output_batch_id: null,
      material_cost_amount: null,
    });
    expect(await allOrderFlows(blocked.id)).toEqual([]);

    const cancelledPlaceholder = await cancelProcessingOrder(
      writeCtx({}, {
        params: { id: placeholder.id },
        headers: { 'if-match': '"1"' },
      }).ctx,
    );
    expect(cancelledPlaceholder).toMatchObject({ status: '已取消', version: 2 });
    expect(await batchSnapshot(direct.batchId)).toMatchObject({
      inbound_qty: '150',
      pending_execution_qty: '50',
      available_qty: '100',
      held_by_processor_id: PROCESSOR_ID,
    });

    const completed = await completeProcessingOrder(
      writeCtx({}, {
        params: { id: blocked.id },
        headers: { 'if-match': '"1"' },
        body: { lossQty: '0' },
      }).ctx,
    );
    expect(completed.status).toBe('已完成');
    expect(await orderState(blocked.id)).toMatchObject({
      status: '已完成',
      version: 2,
      transit_stage: null,
      output_batch_id: expect.any(String),
    });
    expect(await positiveHoldings(direct.batchId)).toEqual([
      { processor_id: PROCESSOR_ID, qty: '100' },
    ]);
    expect(await holdingSource(direct.batchId, 'A', direct.sourceDocId)).toEqual({
      qty: '100',
      consumed_qty: '0',
    });
    expect(await batchSnapshot(direct.batchId)).toEqual({
      inbound_qty: '100',
      in_transit_qty: '0',
      outbound_transit_qty: '0',
      pending_execution_qty: '0',
      available_qty: '100',
      held_by_processor_id: PROCESSOR_ID,
    });
    expect(await batchOrderFlows(direct.batchId, blocked.id)).toEqual([
      { delta: '-50', source_doc_type: 'B' },
    ]);

    const short = await createDirectPurchaseBatch('100');
    await test.database.query(
      `UPDATE inventory_batch SET inbound_qty = 150 WHERE id = $1::uuid`,
      [short.batchId],
    );
    const insufficient = await createOne({
      processorId: PROCESSOR_3_ID,
      materialBatchIds: [{ batchId: short.batchId, qty: '51.000000' }],
      inputQty: '51',
    });
    await expect(
      completeProcessingOrder(
        writeCtx({}, {
          params: { id: insufficient.id },
          headers: { 'if-match': '"1"' },
          body: { lossQty: '0' },
        }).ctx,
      ),
    ).rejects.toMatchObject({
      code: 'STATE_CONFLICT',
      details: { reason: 'INSUFFICIENT_UNHELD_INVENTORY' },
    });
    expect(await orderState(insufficient.id)).toEqual({
      status: '进行中',
      version: 1,
      transit_stage: null,
      output_batch_id: null,
      material_cost_amount: null,
    });
    expect(await allOrderFlows(insufficient.id)).toEqual([]);
    expect(await batchSnapshot(short.batchId)).toEqual({
      inbound_qty: '150',
      in_transit_qty: '0',
      outbound_transit_qty: '0',
      pending_execution_qty: '51',
      available_qty: '99',
      held_by_processor_id: PROCESSOR_ID,
    });
    expect(await positiveHoldings(short.batchId)).toEqual([
      { processor_id: PROCESSOR_ID, qty: '100' },
    ]);
    expect(await holdingSource(short.batchId, 'A', short.sourceDocId)).toEqual({
      qty: '100',
      consumed_qty: '0',
    });
  });

  it('补修回归：异厂只能消耗未持有余量（成品发运刚好够、不足与撤销）', async () => {
    const direct = await createDirectPurchaseBatch('100');
    await test.database.query(
      `UPDATE inventory_batch SET inbound_qty = 150 WHERE id = $1::uuid`,
      [direct.batchId],
    );
    const shippedOrder = await createOne({
      processorId: PROCESSOR_3_ID,
      materialBatchIds: [{ batchId: direct.batchId, qty: '50.000000' }],
      inputQty: '50',
    });
    const shipped = await ship(shippedOrder.id, {
      transitStage: 'finished',
      transitTo: 'warehouse',
      lossQty: '0',
      custodianId: DEMO_IDS.ownerEmployeeId,
    }, 1);
    expect(shipped).toMatchObject({ status: '在途', version: 2, transitStage: 'finished' });
    expect(await orderState(shippedOrder.id)).toMatchObject({
      status: '在途',
      version: 2,
      transit_stage: 'finished',
      output_batch_id: expect.any(String),
    });
    expect(await positiveHoldings(direct.batchId)).toEqual([
      { processor_id: PROCESSOR_ID, qty: '100' },
    ]);
    expect(await holdingSource(direct.batchId, 'A', direct.sourceDocId)).toEqual({
      qty: '100',
      consumed_qty: '0',
    });
    expect(await batchSnapshot(direct.batchId)).toEqual({
      inbound_qty: '100',
      in_transit_qty: '0',
      outbound_transit_qty: '0',
      pending_execution_qty: '0',
      available_qty: '100',
      held_by_processor_id: PROCESSOR_ID,
    });
    expect(await batchOrderFlows(direct.batchId, shippedOrder.id)).toEqual([
      { delta: '-50', source_doc_type: 'B' },
    ]);

    const revoked = await revoke(shippedOrder.id, 2);
    expect(revoked).toMatchObject({ status: '进行中', version: 3 });
    expect(await orderState(shippedOrder.id)).toMatchObject({
      status: '进行中',
      version: 3,
      transit_stage: null,
      output_batch_id: null,
    });
    expect(await positiveHoldings(direct.batchId)).toEqual([
      { processor_id: PROCESSOR_ID, qty: '100' },
    ]);
    expect(await holdingSource(direct.batchId, 'A', direct.sourceDocId)).toEqual({
      qty: '100',
      consumed_qty: '0',
    });
    expect(await batchSnapshot(direct.batchId)).toEqual({
      inbound_qty: '150',
      in_transit_qty: '0',
      outbound_transit_qty: '0',
      pending_execution_qty: '50',
      available_qty: '100',
      held_by_processor_id: PROCESSOR_ID,
    });
    expect(await batchOrderFlows(direct.batchId, shippedOrder.id)).toEqual([
      { delta: '-50', source_doc_type: 'B' },
      { delta: '50', source_doc_type: 'B' },
    ]);

    const short = await createDirectPurchaseBatch('100');
    await test.database.query(
      `UPDATE inventory_batch SET inbound_qty = 150 WHERE id = $1::uuid`,
      [short.batchId],
    );
    const insufficient = await createOne({
      processorId: PROCESSOR_3_ID,
      materialBatchIds: [{ batchId: short.batchId, qty: '51.000000' }],
      inputQty: '51',
    });
    await expect(
      ship(insufficient.id, {
        transitStage: 'finished',
        transitTo: 'warehouse',
        lossQty: '0',
        custodianId: DEMO_IDS.ownerEmployeeId,
      }, 1),
    ).rejects.toMatchObject({
      code: 'STATE_CONFLICT',
      details: { reason: 'INSUFFICIENT_UNHELD_INVENTORY' },
    });
    expect(await orderState(insufficient.id)).toEqual({
      status: '进行中',
      version: 1,
      transit_stage: null,
      output_batch_id: null,
      material_cost_amount: null,
    });
    expect(await allOrderFlows(insufficient.id)).toEqual([]);
    expect(await positiveHoldings(short.batchId)).toEqual([
      { processor_id: PROCESSOR_ID, qty: '100' },
    ]);
    expect(await holdingSource(short.batchId, 'A', short.sourceDocId)).toEqual({
      qty: '100',
      consumed_qty: '0',
    });
    expect(await batchSnapshot(short.batchId)).toEqual({
      inbound_qty: '150',
      in_transit_qty: '0',
      outbound_transit_qty: '0',
      pending_execution_qty: '51',
      available_qty: '99',
      held_by_processor_id: PROCESSOR_ID,
    });
  });

  it('补修阻塞：库存恰好200时甲领100在途或待执行，乙同厂/异厂直接完成剩余100不被重复扣减', async () => {
    for (const processorId of [PROCESSOR_ID, PROCESSOR_3_ID]) {
      for (const branch of ['在途', '到厂待执行'] as const) {
        await resetExactBatch('200');
        const orderA = await createOne({
          processorId: PROCESSOR_ID,
          materialBatchIds: [{ batchId: BATCH_ID, qty: '100.000000' }],
          inputQty: '100',
        });
        await ship(orderA.id, { transitStage: 'materials' });
        if (branch === '到厂待执行') await receive(orderA.id, 2);
        const orderB = await createOne({
          processorId,
          materialBatchIds: [{ batchId: BATCH_ID, qty: '100.000000' }],
          inputQty: '100',
        });
        const completed = await completeProcessingOrder(
          writeCtx({}, {
            params: { id: orderB.id },
            headers: { 'if-match': '"1"' },
            body: { lossQty: '0' },
          }).ctx,
        );
        expect(completed.status).toBe('已完成');
        expect(await orderState(orderB.id)).toMatchObject({
          status: '已完成',
          version: 2,
          transit_stage: null,
          output_batch_id: expect.any(String),
        });
        expect(await orderState(orderA.id)).toMatchObject(
          branch === '在途'
            ? { status: '在途', version: 2, transit_stage: 'materials' }
            : { status: '进行中', version: 3, transit_stage: null },
        );
        expect(await positiveHoldings()).toEqual([
          { processor_id: PROCESSOR_ID, qty: '100' },
        ]);
        expect(await holdingSource(BATCH_ID, 'B', orderA.id)).toEqual({
          qty: '100',
          consumed_qty: '0',
        });
        expect(await batchSnapshot()).toEqual(
          branch === '在途'
            ? {
                inbound_qty: '100',
                in_transit_qty: '100',
                outbound_transit_qty: '100',
                pending_execution_qty: '0',
                available_qty: '0',
                held_by_processor_id: PROCESSOR_ID,
              }
            : {
                inbound_qty: '100',
                in_transit_qty: '0',
                outbound_transit_qty: '0',
                pending_execution_qty: '100',
                available_qty: '0',
                held_by_processor_id: PROCESSOR_ID,
              },
        );
        expect(await batchOrderFlows(BATCH_ID, orderB.id)).toEqual([
          { delta: '-100', source_doc_type: 'B' },
        ]);

        if (branch === '在途') {
          const revokedA = await revoke(orderA.id, 2);
          expect(revokedA).toMatchObject({ status: '进行中', version: 3 });
          expect(await positiveHoldings()).toEqual([]);
          expect(await batchSnapshot()).toEqual({
            inbound_qty: '100',
            in_transit_qty: '0',
            outbound_transit_qty: '0',
            pending_execution_qty: '100',
            available_qty: '0',
            held_by_processor_id: null,
          });
        } else {
          const cancelledA = await cancelProcessingOrder(
            writeCtx({}, {
              params: { id: orderA.id },
              headers: { 'if-match': '"3"' },
            }).ctx,
          );
          expect(cancelledA).toMatchObject({ status: '已取消', version: 4 });
          expect(await positiveHoldings()).toEqual([]);
          expect(await batchSnapshot()).toEqual({
            inbound_qty: '100',
            in_transit_qty: '0',
            outbound_transit_qty: '0',
            pending_execution_qty: '0',
            available_qty: '100',
            held_by_processor_id: null,
          });
        }
      }
    }
  });

  it('补修阻塞：库存恰好200时乙同厂/异厂成品发运剩余100，甲持有与在途/待执行保留且撤销正常', async () => {
    const finishedBody = {
      transitStage: 'finished',
      transitTo: 'warehouse',
      lossQty: '0',
      custodianId: DEMO_IDS.ownerEmployeeId,
    };
    for (const processorId of [PROCESSOR_ID, PROCESSOR_3_ID]) {
      for (const branch of ['在途', '到厂待执行'] as const) {
        await resetExactBatch('200');
        const orderA = await createOne({
          processorId: PROCESSOR_ID,
          materialBatchIds: [{ batchId: BATCH_ID, qty: '100.000000' }],
          inputQty: '100',
        });
        await ship(orderA.id, { transitStage: 'materials' });
        if (branch === '到厂待执行') await receive(orderA.id, 2);
        const orderB = await createOne({
          processorId,
          materialBatchIds: [{ batchId: BATCH_ID, qty: '100.000000' }],
          inputQty: '100',
        });
        const shipped = await ship(orderB.id, finishedBody, 1);
        expect(shipped).toMatchObject({
          status: '在途',
          version: 2,
          transitStage: 'finished',
        });
        expect(await orderState(orderB.id)).toMatchObject({
          status: '在途',
          version: 2,
          transit_stage: 'finished',
          output_batch_id: expect.any(String),
        });
        expect(await orderState(orderA.id)).toMatchObject(
          branch === '在途'
            ? { status: '在途', version: 2, transit_stage: 'materials' }
            : { status: '进行中', version: 3, transit_stage: null },
        );
        expect(await positiveHoldings()).toEqual([
          { processor_id: PROCESSOR_ID, qty: '100' },
        ]);
        expect(await holdingSource(BATCH_ID, 'B', orderA.id)).toEqual({
          qty: '100',
          consumed_qty: '0',
        });
        expect(await batchSnapshot()).toEqual(
          branch === '在途'
            ? {
                inbound_qty: '100',
                in_transit_qty: '100',
                outbound_transit_qty: '100',
                pending_execution_qty: '0',
                available_qty: '0',
                held_by_processor_id: PROCESSOR_ID,
              }
            : {
                inbound_qty: '100',
                in_transit_qty: '0',
                outbound_transit_qty: '0',
                pending_execution_qty: '100',
                available_qty: '0',
                held_by_processor_id: PROCESSOR_ID,
              },
        );
        expect(await batchOrderFlows(BATCH_ID, orderB.id)).toEqual([
          { delta: '-100', source_doc_type: 'B' },
        ]);

        const revoked = await revoke(orderB.id, 2);
        expect(revoked).toMatchObject({ status: '进行中', version: 3 });
        expect(await orderState(orderB.id)).toMatchObject({
          status: '进行中',
          version: 3,
          transit_stage: null,
          output_batch_id: null,
          material_cost_amount: null,
        });
        expect(await orderState(orderA.id)).toMatchObject(
          branch === '在途'
            ? { status: '在途', version: 2, transit_stage: 'materials' }
            : { status: '进行中', version: 3, transit_stage: null },
        );
        expect(await positiveHoldings()).toEqual([
          { processor_id: PROCESSOR_ID, qty: '100' },
        ]);
        expect(await holdingSource(BATCH_ID, 'B', orderA.id)).toEqual({
          qty: '100',
          consumed_qty: '0',
        });
        expect(await batchSnapshot()).toEqual(
          branch === '在途'
            ? {
                inbound_qty: '200',
                in_transit_qty: '100',
                outbound_transit_qty: '100',
                pending_execution_qty: '100',
                available_qty: '0',
                held_by_processor_id: PROCESSOR_ID,
              }
            : {
                inbound_qty: '200',
                in_transit_qty: '0',
                outbound_transit_qty: '0',
                pending_execution_qty: '200',
                available_qty: '0',
                held_by_processor_id: PROCESSOR_ID,
              },
        );
        expect(await batchOrderFlows(BATCH_ID, orderB.id)).toEqual([
          { delta: '-100', source_doc_type: 'B' },
          { delta: '100', source_doc_type: 'B' },
        ]);
      }
    }
  });

  it('补修阻塞：混合持有边界只扣真实重叠，余量刚好够与不足均按实际库存校验且无副作用', async () => {
    for (const branch of ['在途', '到厂待执行'] as const) {
      const direct = await createDirectPurchaseBatch('100', PROCESSOR_ID);
      await test.database.query(
        `UPDATE inventory_batch SET inbound_qty = 250 WHERE id = $1::uuid`,
        [direct.batchId],
      );
      const materialOrder = await createOne({
        processorId: PROCESSOR_ID,
        materialBatchIds: [{ batchId: direct.batchId, qty: '100.000000' }],
        inputQty: '100',
      });
      await ship(materialOrder.id, { transitStage: 'materials' });
      if (branch === '到厂待执行') await receive(materialOrder.id, 2);
      expect(await positiveHoldings(direct.batchId)).toEqual([
        { processor_id: PROCESSOR_ID, qty: '200' },
      ]);
      expect(await batchSnapshot(direct.batchId)).toEqual(
        branch === '在途'
          ? {
              inbound_qty: '250',
              in_transit_qty: '100',
              outbound_transit_qty: '100',
              pending_execution_qty: '0',
              available_qty: '150',
              held_by_processor_id: PROCESSOR_ID,
            }
          : {
              inbound_qty: '250',
              in_transit_qty: '0',
              outbound_transit_qty: '0',
              pending_execution_qty: '100',
              available_qty: '150',
              held_by_processor_id: PROCESSOR_ID,
            },
      );

      const shortOrder = await createOne({
        processorId: PROCESSOR_3_ID,
        materialBatchIds: [{ batchId: direct.batchId, qty: '51.000000' }],
        inputQty: '51',
      });
      await expect(
        completeProcessingOrder(
          writeCtx({}, {
            params: { id: shortOrder.id },
            headers: { 'if-match': '"1"' },
            body: { lossQty: '0' },
          }).ctx,
        ),
      ).rejects.toMatchObject({
        code: 'STATE_CONFLICT',
        details: {
          reason: 'INSUFFICIENT_UNHELD_INVENTORY',
          requestedQty: '51',
          freeQty: '50',
        },
      });
      expect(await orderState(shortOrder.id)).toEqual({
        status: '进行中',
        version: 1,
        transit_stage: null,
        output_batch_id: null,
        material_cost_amount: null,
      });
      expect(await allOrderFlows(shortOrder.id)).toEqual([]);
      expect(await positiveHoldings(direct.batchId)).toEqual([
        { processor_id: PROCESSOR_ID, qty: '200' },
      ]);
      expect(await holdingSource(direct.batchId, 'A', direct.sourceDocId)).toEqual({
        qty: '100',
        consumed_qty: '0',
      });
      expect(await holdingSource(direct.batchId, 'B', materialOrder.id)).toEqual({
        qty: '100',
        consumed_qty: '0',
      });
      expect(await batchSnapshot(direct.batchId)).toEqual(
        branch === '在途'
          ? {
              inbound_qty: '250',
              in_transit_qty: '100',
              outbound_transit_qty: '100',
              pending_execution_qty: '51',
              available_qty: '99',
              held_by_processor_id: PROCESSOR_ID,
            }
          : {
              inbound_qty: '250',
              in_transit_qty: '0',
              outbound_transit_qty: '0',
              pending_execution_qty: '151',
              available_qty: '99',
              held_by_processor_id: PROCESSOR_ID,
            },
      );

      const cancelledShort = await cancelProcessingOrder(
        writeCtx({}, {
          params: { id: shortOrder.id },
          headers: { 'if-match': '"1"' },
        }).ctx,
      );
      expect(cancelledShort).toMatchObject({ status: '已取消', version: 2 });

      const crossOrder = await createOne({
        processorId: PROCESSOR_3_ID,
        materialBatchIds: [{ batchId: direct.batchId, qty: '50.000000' }],
        inputQty: '50',
      });
      const completedCross = await completeProcessingOrder(
        writeCtx({}, {
          params: { id: crossOrder.id },
          headers: { 'if-match': '"1"' },
          body: { lossQty: '0' },
        }).ctx,
      );
      expect(completedCross.status).toBe('已完成');
      expect(await positiveHoldings(direct.batchId)).toEqual([
        { processor_id: PROCESSOR_ID, qty: '200' },
      ]);
      expect(await holdingSource(direct.batchId, 'A', direct.sourceDocId)).toEqual({
        qty: '100',
        consumed_qty: '0',
      });
      expect(await holdingSource(direct.batchId, 'B', materialOrder.id)).toEqual({
        qty: '100',
        consumed_qty: '0',
      });
      expect(await batchOrderFlows(direct.batchId, crossOrder.id)).toEqual([
        { delta: '-50', source_doc_type: 'B' },
      ]);
      expect(await batchSnapshot(direct.batchId)).toEqual(
        branch === '在途'
          ? {
              inbound_qty: '200',
              in_transit_qty: '100',
              outbound_transit_qty: '100',
              pending_execution_qty: '0',
              available_qty: '100',
              held_by_processor_id: PROCESSOR_ID,
            }
          : {
              inbound_qty: '200',
              in_transit_qty: '0',
              outbound_transit_qty: '0',
              pending_execution_qty: '100',
              available_qty: '100',
              held_by_processor_id: PROCESSOR_ID,
            },
      );

      if (branch === '在途') await receive(materialOrder.id, 2);
      const completedMaterial = await completeProcessingOrder(
        writeCtx({}, {
          params: { id: materialOrder.id },
          headers: { 'if-match': '"3"' },
          body: { lossQty: '0' },
        }).ctx,
      );
      expect(completedMaterial.status).toBe('已完成');
      expect(await positiveHoldings(direct.batchId)).toEqual([
        { processor_id: PROCESSOR_ID, qty: '100' },
      ]);
      expect(await holdingSource(direct.batchId, 'A', direct.sourceDocId)).toEqual({
        qty: '100',
        consumed_qty: '0',
      });
      expect(await holdingSource(direct.batchId, 'B', materialOrder.id)).toEqual({
        qty: '100',
        consumed_qty: '100',
      });
      expect(await batchSnapshot(direct.batchId)).toEqual({
        inbound_qty: '100',
        in_transit_qty: '0',
        outbound_transit_qty: '0',
        pending_execution_qty: '0',
        available_qty: '100',
        held_by_processor_id: PROCESSOR_ID,
      });
      expect(await batchOrderFlows(direct.batchId, materialOrder.id)).toEqual([
        { delta: '-100', source_doc_type: 'B' },
      ]);
    }
  });
});
