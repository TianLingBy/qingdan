import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../apps/api/src/app.js";
import { hashSessionToken } from "../apps/api/src/platform/auth/session-store.js";
import { testConfig } from "../apps/api/src/platform/config.js";
import { DEMO_IDS, seed } from "../apps/api/src/platform/db/seed.js";
import {
  createTestDatabase,
  type TestDatabase,
} from "../apps/api/src/testing/pglite.js";

/**
 * #605 定向验收（第一片，仅普通开发者会话）。
 *
 * 证明：一个「已登录、且现有开发者授权全部授予」的普通开发者，仍然不能进入客户业务读取、
 * 不能写客户业务、不能走 GET 型导出；同一 Cookie 在开发者 me / 目录上必须正常。
 *
 * 这不是将来「已选户主账号」的验收：本文件只验证普通会话的拒绝基线，
 * 主账号受控指定、显式选户、切户、审计等二期能力仍未实现，需另行验收。
 *
 * 复用仓库既有 PGlite 迁移、seed、buildApp + Fastify inject 和 admin_session 夹具；
 * 只用合成身份（13900000605），不读真实账号、不发短信、不提交。
 */

const PUBLIC_BASE_URL = "https://qingdan.example";
const DEVELOPER_PHONE = "13900000605";

/** 全部现有开发者授权（与 auth.ts 的 developerScopes 一一对应）。 */
const ALL_DEVELOPER_SCOPES = [
  "api_integration.read",
  "api_integration.create",
  "api_integration.update",
  "developer_customer_accounts.read",
  "developer_customer_accounts.create",
  "developer_customer_accounts.update",
  "developer_tenants.create",
  "developer_tenants.update",
] as const;

const BUSINESS_CUSTOMER_ID = randomUUID();
const BUSINESS_PRODUCT_ID = randomUUID();
const BUSINESS_BATCH_ID = randomUUID();
const BUSINESS_ORDER_ID = randomUUID();
const BUSINESS_MARKER = randomUUID().slice(0, 8);
const BUSINESS_CUSTOMER_NAME = `#605 业务客户 ${BUSINESS_MARKER}`;
const BUSINESS_PRODUCT_NAME = `#605 业务商品 ${BUSINESS_MARKER}`;
const BUSINESS_BATCH_NO = `605-BATCH-${BUSINESS_MARKER}`;
const BUSINESS_ORDER_NO = `E-605-${BUSINESS_MARKER}`;

/** 业务响应里不允许出现的任何业务标识。 */
const BUSINESS_MARKERS = [
  BUSINESS_CUSTOMER_NAME,
  BUSINESS_PRODUCT_NAME,
  BUSINESS_BATCH_NO,
  BUSINESS_ORDER_NO,
  DEMO_IDS.tenantId,
] as const;

type TestApp = ReturnType<typeof buildApp>;
type InjectResponse = { statusCode: number; body: string; json(): Record<string, unknown> };

describe("#605 普通开发者全授权仍不能进入业务读写/导出", () => {
  let test: TestDatabase;
  let app: TestApp;
  let developerId: string;
  let developerCookie: string;

  function expectDenied(response: InjectResponse): void {
    // 当前实现是「控制台 Cookie 不是员工凭证」→ 401；
    // 若将来主账号实现改成显式 403，仍应保持拒绝，所以两者都接受。
    expect([401, 403]).toContain(response.statusCode);
    expect(["UNAUTHENTICATED", "FORBIDDEN"]).toContain(
      (response.json() as { code?: string }).code,
    );
  }

  function expectNoBusinessContent(response: InjectResponse): void {
    for (const marker of BUSINESS_MARKERS)
      expect(response.body).not.toContain(marker);
  }

  async function businessSnapshot() {
    const counts = await test.database.query<{
      orders: number;
      customers: number;
      products: number;
      batches: number;
    }>(`SELECT
      (SELECT count(*) FROM sales_order)::int AS orders,
      (SELECT count(*) FROM customer)::int AS customers,
      (SELECT count(*) FROM product)::int AS products,
      (SELECT count(*) FROM inventory_batch)::int AS batches`);
    const order = await test.database.query<{
      order_no: string;
      total_amount: string;
      version: number;
      status: string;
    }>(
      `SELECT order_no, total_amount::text AS total_amount, version, status
         FROM sales_order WHERE id = $1`,
      [BUSINESS_ORDER_ID],
    );
    return { counts: counts.rows[0], order: order.rows[0] };
  }

  beforeAll(async () => {
    test = await createTestDatabase();
    await seed(test.database);

    // 真实业务数据：一个客户、一个商品、一个批次、一张已存在销售单。
    // 拒绝请求必须既不读走这些内容，也不改变它们。
    await test.database.query(
      `INSERT INTO customer (id, tenant_id, company_id, customer_no, name)
       VALUES ($1, $2, $3, NULL, $4)`,
      [
        BUSINESS_CUSTOMER_ID,
        DEMO_IDS.tenantId,
        DEMO_IDS.companyId,
        BUSINESS_CUSTOMER_NAME,
      ],
    );
    await test.database.query(
      `INSERT INTO product (id, tenant_id, company_id, product_no, name, aliases, unit)
       VALUES ($1, $2, $3, NULL, $4, '{}', '件')`,
      [
        BUSINESS_PRODUCT_ID,
        DEMO_IDS.tenantId,
        DEMO_IDS.companyId,
        BUSINESS_PRODUCT_NAME,
      ],
    );
    await test.database.query(
      `INSERT INTO inventory_batch
         (id, tenant_id, company_id, product_id, batch_no, locked_unit_cost,
          inbound_qty, referenced_qty, in_transit_qty, pending_execution_qty, custodian_id)
       VALUES ($1, $2, $3, $4, $5, '10', '1000', '0', '0', '0', $6)`,
      [
        BUSINESS_BATCH_ID,
        DEMO_IDS.tenantId,
        DEMO_IDS.companyId,
        BUSINESS_PRODUCT_ID,
        BUSINESS_BATCH_NO,
        DEMO_IDS.ownerEmployeeId,
      ],
    );
    await test.database.query(
      `INSERT INTO sales_order
         (id, tenant_id, company_id, order_no, customer_id, handler_id,
          status, goods_amount, fee_amount, total_amount, version)
       VALUES ($1, $2, $3, $4, $5, $6, '进行中', 100, 0, 100, 1)`,
      [
        BUSINESS_ORDER_ID,
        DEMO_IDS.tenantId,
        DEMO_IDS.companyId,
        BUSINESS_ORDER_NO,
        BUSINESS_CUSTOMER_ID,
        DEMO_IDS.ownerEmployeeId,
      ],
    );

    // 合成「普通开发者」：现有开发者授权全部为 true，但不属于任何客户员工。
    developerId = randomUUID();
    await test.database.query(
      `INSERT INTO admin_account
         (id, name, phone, status, can_create, can_update,
          can_read_customer_accounts, can_create_customer_accounts,
          can_update_customer_accounts, can_create_tenants, can_update_tenants)
       VALUES ($1, $2, $3, 'active', true, true, true, true, true, true, true)`,
      [developerId, "#605 全授权普通开发者", DEVELOPER_PHONE],
    );
    const token = randomBytes(32).toString("hex");
    await test.database.query(
      `INSERT INTO admin_session (id, account_id, token_hash, expires_at)
       VALUES ($1, $2, $3, now() + interval '1 day')`,
      [randomUUID(), developerId, hashSessionToken(token)],
    );
    developerCookie = "qingdan_admin_session=" + token;

    app = buildApp({
      config: testConfig({ publicBaseUrl: PUBLIC_BASE_URL }),
      database: test.database,
      requestIdFactory: () => "req-605-fallback",
    });
    await app.ready();
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await test?.database.close();
  }, 30_000);

  it("阳性对照：同一 Cookie 能读开发者本人身份与两个开发者目录", async () => {
    const headers = {
      cookie: developerCookie,
      "x-request-id": "req-605-ok-me",
    };

    const me = await app.inject({
      method: "GET",
      url: "/api/v1/developer/auth/me",
      headers,
    });
    expect(me.statusCode).toBe(200);
    const identity = me.json() as { id: string; scopes: string[] };
    expect(identity.id).toBe(developerId);
    expect([...identity.scopes].sort()).toEqual(
      [...ALL_DEVELOPER_SCOPES].sort(),
    );

    const accounts = await app.inject({
      method: "GET",
      url: "/api/v1/admin-accounts",
      headers: { ...headers, "x-request-id": "req-605-ok-accounts" },
    });
    expect(accounts.statusCode).toBe(200);
    expect(
      (accounts.json() as { items: Array<{ id: string }> }).items.some(
        (item) => item.id === developerId,
      ),
    ).toBe(true);

    const customers = await app.inject({
      method: "GET",
      url: "/api/v1/developer/customers",
      headers: { ...headers, "x-request-id": "req-605-ok-customers" },
    });
    expect(customers.statusCode).toBe(200);
    expect(
      (customers.json() as { items: Array<{ tenantId: string }> }).items.some(
        (item) => item.tenantId === DEMO_IDS.tenantId,
      ),
    ).toBe(true);
  });

  it("普通开发者不能读六项首批业务数据，也不能读客户或商品目录", async () => {
    const reads = [
      [
        "/api/v1/sales-orders?companyId=" + DEMO_IDS.companyId,
        "req-605-read-sales",
      ],
      ["/api/v1/sales-orders/" + BUSINESS_ORDER_ID, "req-605-read-sales-detail"],
      ["/api/v1/purchase-orders?companyId=" + DEMO_IDS.companyId, "req-605-read-purchases"],
      // 即便目标不存在，也须先拒绝这类凭证，不以资源不存在（404）替代授权。
      ["/api/v1/purchase-orders/" + randomUUID(), "req-605-read-purchase-detail"],
      ["/api/v1/inventory/batches/" + BUSINESS_BATCH_ID, "req-605-read-batch-detail"],
      [
        "/api/v1/customers?companyId=" + DEMO_IDS.companyId,
        "req-605-read-customers",
      ],
      [
        "/api/v1/products?companyId=" + DEMO_IDS.companyId,
        "req-605-read-products",
      ],
      [
        "/api/v1/inventory/batches?companyId=" + DEMO_IDS.companyId,
        "req-605-read-batches",
      ],
    ] as const;

    for (const [url, requestId] of reads) {
      const response = await app.inject({
        method: "GET",
        url,
        headers: { cookie: developerCookie, "x-request-id": requestId },
      });
      expectDenied(response);
      expectNoBusinessContent(response);
      // 成功列表的 JSON 信封是 { items, nextCursor }；拒绝体不能带业务列表。
      expect(response.json()).not.toHaveProperty("items");
    }
  });

  it("业务写入：即使请求体本可开单，也必须被拒且数据库不变", async () => {
    const before = await businessSnapshot();

    // 与 sales HTTP 用例同形状的合法开单请求：如果身份被误放行，会真的创建销售单。
    const response = await app.inject({
      method: "POST",
      url: "/api/v1/sales-orders",
      headers: {
        cookie: developerCookie,
        origin: PUBLIC_BASE_URL,
        "x-request-id": "req-605-write-sales",
      },
      payload: {
        companyId: DEMO_IDS.companyId,
        customerId: BUSINESS_CUSTOMER_ID,
        handlerId: DEMO_IDS.ownerEmployeeId,
        lines: [
          {
            productId: BUSINESS_PRODUCT_ID,
            batchIds: [BUSINESS_BATCH_ID],
            qty: "1",
            unitPrice: "100",
            amount: "0",
          },
        ],
        fees: [],
      },
    });

    expectDenied(response);
    expectNoBusinessContent(response);
    expect(response.json()).not.toHaveProperty("id");
    expect(await businessSnapshot()).toEqual(before);
  });

  it("销售单详情的读取不等于打印权限：拒绝打印且不回打印内容", async () => {
    const response = await app.inject({
      method: "GET",
      url: "/api/v1/sales-orders/" + BUSINESS_ORDER_ID + "/print",
      headers: { cookie: developerCookie },
    });
    expectDenied(response);
    expectNoBusinessContent(response);
    expect(response.json()).not.toHaveProperty("content");
    expect(response.json()).not.toHaveProperty("filename");
    expect(response.headers["content-disposition"]).toBeUndefined();
  });

  it("GET 型导出：三个 CSV 导出全部拒绝，不回 CSV / 附件头 / 业务内容", async () => {
    const exports = [
      ["/api/v1/sales-orders/export", "req-605-export-sales"],
      ["/api/v1/purchase-orders/export", "req-605-export-purchase"],
      ["/api/v1/inventory/batches/export", "req-605-export-batches"],
    ] as const;

    for (const [url, requestId] of exports) {
      const response = await app.inject({
        method: "GET",
        url,
        headers: { cookie: developerCookie, "x-request-id": requestId },
      });
      expectDenied(response);
      expectNoBusinessContent(response);
      expect(String(response.headers["content-type"] ?? "")).not.toContain(
        "text/csv",
      );
      expect(response.headers["content-disposition"]).toBeUndefined();
    }
  });
});
