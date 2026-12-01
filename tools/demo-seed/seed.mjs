#!/usr/bin/env node
/**
 * 演示库种子数据（与设计稿 v3.0 同构）。
 *
 * 为什么是独立脚本、而不是改 apps/api 的 seed：
 * - `apps/api` 属后端冻结区（见 docs/BACKEND-FROZEN.md），业务单据也不该由 SQL 直插绕过状态机；
 * - 这个脚本只调 HTTP API，等于替演示租户「手工点一遍」，任何时候都能跑、跑坏了删库重来。
 *
 * 用法（本机 E 盘部署）：
 *   pwsh -NoProfile -File 'E:\qingdan-server\issue-login-code.ps1' -Phone 10000000001 -Code 000000
 *   $env:NODE_TLS_REJECT_UNAUTHORIZED='0'
 *   node tools/demo-seed/seed.mjs --phone 10000000001 --code 000000
 *
 * 目标数据量（取自 design/v3.0/index.html 的假数据）：
 *   商品 5 / 客户 4 / 供应商 4 / 加工厂 3
 *   采购单 10（进行中 3、在途 3、已完成 3、已取消 1）
 *   销售单 6、加工单 3、内贸单 3、盘点 4（待审批 2、已批准 1、已驳回 1）
 *
 * 幂等：所有主数据按名称查重，已存在就复用；单据每次都新建（演示库允许重复单）。
 */

const BASE = process.env.QINGDAN_BASE_URL ?? 'https://qingdan.internal';

function argOf(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i === -1 ? fallback : process.argv[i + 1];
}

const PHONE = argOf('phone', '10000000001');
const CODE = argOf('code', '000000');

let cookie = '';
const log = (...parts) => console.log(...parts);

async function api(method, path, body, extraHeaders = {}) {
  // 服务端要求 Cookie 认证的非安全请求带同源 Origin（apps/api/src/platform/auth/…），
  // 脚本不是浏览器，得自己补。
  const headers = {
    'Content-Type': 'application/json',
    Origin: BASE.replace(/\/$/, ''),
    Referer: `${BASE.replace(/\/$/, '')}/`,
    ...extraHeaders,
  };
  if (cookie) headers.Cookie = cookie;
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const setCookie = res.headers.getSetCookie?.() ?? [];
  if (setCookie.length > 0) cookie = setCookie.map((c) => c.split(';')[0]).join('; ');
  const text = await res.text();
  let json;
  try {
    json = text === '' ? undefined : JSON.parse(text);
  } catch {
    json = text;
  }
  if (!res.ok) {
    const detail = typeof json === 'object' ? JSON.stringify(json) : String(json);
    throw new Error(`${method} ${path} → ${res.status} ${detail.slice(0, 400)}`);
  }
  return json;
}

/** 状态机类端点一律要 If-Match 强 ETag（`"<version>"`），缺了就是 428。 */
const etag = (version) => ({ 'If-Match': `"${version}"` });

async function login() {  await api('POST', '/api/v1/auth/login', { phone: PHONE, code: CODE });
  const me = await api('GET', '/api/v1/auth/me');
  log(`登录成功：${me.displayName}（${me.employeeId}）isOwner=${me.isOwner}`);
  return me;
}

/** 主数据按名称查重：先搜列表，找不到再建。 */
async function ensureList(kind, companyId, wanted) {
  const existing = await api('GET', `/api/v1/${kind}?companyId=${companyId}&limit=200`);
  const items = existing.items ?? existing.data ?? existing;
  const byName = new Map(items.map((it) => [it.name, it]));
  const result = [];
  for (const spec of wanted) {
    const found = byName.get(spec.name);
    if (found) {
      result.push(found);
      continue;
    }
    const created = await api('POST', `/api/v1/${kind}`, { companyId, ...spec });
    log(`  + ${kind} ${spec.name}`);
    result.push(created);
  }
  return result;
}

const D = (v) => String(v);

async function main() {
  const me = await login();
  const companies = await api('GET', '/api/v1/companies?limit=100');
  const companyList = companies.items ?? companies;
  const companyId = companyList[0].id;
  log(`主公司：${companyList[0].name}（${companyId}）`);

  // ---- 主数据 ----
  const products = await ensureList('products', companyId, [
    { name: '特级冷萃咖啡豆', unit: '袋', spec: '12 袋 / 箱', referencePrice: '155' },
    { name: '有机燕麦奶 1L', unit: '盒', spec: '12 盒 / 箱', referencePrice: '110' },
    { name: '烘焙坚果礼盒', unit: '盒', spec: '6 罐 / 盒', referencePrice: '160' },
    { name: '冷链果汁拼箱', unit: '件', spec: '24 瓶 / 件', referencePrice: '96' },
    { name: '阿拉比卡生豆', unit: 'kg', spec: '按 kg 计', referencePrice: '84' },
  ]);
  const customers = await ensureList('customers', companyId, [
    { name: '华东优选贸易' },
    { name: '南山生鲜连锁' },
    { name: '星辰餐饮集团' },
    { name: '绿野社区商超' },
  ]);
  const suppliers = await ensureList('suppliers', companyId, [
    { name: '华源粮油', suppliedMaterials: ['咖啡豆', '生豆'] },
    { name: '云南臻选庄园', suppliedMaterials: ['生豆'] },
    { name: '北欧植基原料', suppliedMaterials: ['燕麦奶'] },
    { name: '粤海包装', suppliedMaterials: ['包装'] },
  ]);
  const processors = await ensureList('processors', companyId, [
    { name: '星火烘焙厂' },
    { name: '恒温冷链加工' },
    { name: '坚果分装厂' },
  ]);

  // ---- 采购单 10 张 ----
  const lib = (i) => ({
    lineNo: 1,
    productId: products[i % products.length].id,
    qty: D(10 + i),
    unitPrice: D(60 + i * 5),
    amount: D((10 + i) * (60 + i * 5)),
  });

  const made = [];
  for (let i = 0; i < 10; i += 1) {
    const order = await api('POST', '/api/v1/purchase-orders', {
      companyId,
      supplierId: suppliers[i % suppliers.length].id,
      handlerId: me.employeeId,
      lines: [lib(i)],
    });
    made.push(order);
  }
  log(`  + 采购单 10 张（进行中）`);

  // 在途 3 张：3..5（发货要逐行指定去向，lineNo 从 1 起）
  for (const index of [3, 4, 5]) {
    await api(
      'POST',
      `/api/v1/purchase-orders/${made[index].id}/ship`,
      { lines: [{ lineNo: 1, transitTo: 'warehouse' }] },
      etag(made[index].version),
    );
  }
  log('  + 采购单 3 张发货（在途）');

  // 已完成 3 张：6..8 —— 先发货在途、再到货确认（receive 会生成库存批次）
  for (const index of [6, 7, 8]) {
    const shipped = await api(
      'POST',
      `/api/v1/purchase-orders/${made[index].id}/ship`,
      { lines: [{ lineNo: 1, transitTo: 'warehouse' }] },
      etag(made[index].version),
    );
    const version = shipped?.version ?? (await api('GET', `/api/v1/purchase-orders/${made[index].id}`)).version;
    await api(
      'POST',
      `/api/v1/purchase-orders/${made[index].id}/receive`,
      {},
      etag(version),
    );
  }
  log('  + 采购单 3 张到货确认（已完成，生成批次）');

  // 已取消 1 张：9
  await api(
    'POST',
    `/api/v1/purchase-orders/${made[9].id}/cancel`,
    { reason: '演示数据：供应商停产' },
    etag(made[9].version),
  );
  log('  + 采购单 1 张取消（已取消）');

  // ---- 库存批次 → 销售单 ----
  const batches = await api('GET', `/api/v1/inventory/batches?companyId=${companyId}&limit=200`);
  const batchList = batches.items ?? batches;
  log(`  库存批次 ${batchList.length} 个`);

  let salesCount = 0;
  for (let i = 0; i < Math.min(6, batchList.length); i += 1) {
    const batch = batchList[i];
    const availableQty = Number(batch.availableQty ?? batch.qtyAvailable ?? 1);
    const qty = Math.max(1, Math.min(3, Math.floor(availableQty / 2)));
    try {
      const order = await api('POST', '/api/v1/sales-orders', {
        companyId,
        customerId: customers[i % customers.length].id,
        handlerId: me.employeeId,
        lines: [
          {
            productId: batch.productId,
            batchIds: [batch.id],
            qty: D(qty),
            unitPrice: D(200),
            amount: D(qty * 200),
          },
        ],
      });
      salesCount += 1;
      if (i < 2) {
        await api(
          'POST',
          `/api/v1/sales-orders/${order.id}/ship`,
          { lines: [] },
          etag(order.version),
        );
      }
    } catch (error) {
      log(`  ! 销售单 ${i + 1} 建失败：${String(error.message).slice(0, 180)}`);
    }
  }
  log(`  + 销售单 ${salesCount} 张（其中 2 张已发货）`);

  // ---- 加工单 3 张（引用可用批次）----
  let processing = 0;
  for (let i = 0; i < Math.min(3, batchList.length); i += 1) {
    const batch = batchList[i];
    const availableQty = Number(batch.availableQty ?? batch.qtyAvailable ?? 1);
    if (availableQty < 2) continue;
    try {
      await api('POST', '/api/v1/processing-orders', {
        companyId,
        processorId: processors[i % processors.length].id,
        outputProductId: products[(i + 1) % products.length].id,
        handlerId: me.employeeId,
        materialBatchIds: [{ batchId: batch.id, qty: D(1) }],
        inputQty: D(1),
        fees: [{ feeName: '加工费', qty: D(1), unitPrice: D(50), amount: D(50) }],
      });
      processing += 1;
    } catch (error) {
      log(`  ! 加工单 ${i + 1} 建失败：${String(error.message).slice(0, 180)}`);
    }
  }
  log(`  + 加工单 ${processing} 张（进行中）`);

  // ---- 盘点 4 张 ----
  let stocktakes = 0;
  const stocktakePlan = [
    { kind: 'increases', delta: 4, approve: false, reject: false },
    { kind: 'increases', delta: 2, approve: false, reject: false },
    { kind: 'decreases', delta: -2, approve: true, reject: false },
    { kind: 'decreases', delta: -1, approve: false, reject: true },
  ];
  for (const [index, plan] of stocktakePlan.entries()) {
    const batch = batchList[index % Math.max(1, batchList.length)];
    if (!batch) break;
    const bookQty = Number(batch.availableQty ?? batch.qtyAvailable ?? 1);
    const actualQty = bookQty + plan.delta;
    if (actualQty < 0) continue;
    try {
      const created = await api('POST', `/api/v1/stocktakes/${plan.kind}`, {
        companyId,
        batchId: batch.id,
        bookQty: D(bookQty),
        actualQty: D(actualQty),
        remark: plan.delta > 0 ? '演示数据：到货多出几件，待核实' : '演示数据：破损短少',
      });
      stocktakes += 1;
      if (plan.approve) {
        await api('POST', `/api/v1/stocktakes/${created.id}/approve`, {}, etag(created.version));
      }
      if (plan.reject) {
        await api(
          'POST',
          `/api/v1/stocktakes/${created.id}/reject`,
          { reason: '演示数据：原因不成立' },
          etag(created.version),
        );
      }
    } catch (error) {
      log(`  ! 盘点 ${index + 1} 建失败：${String(error.message).slice(0, 180)}`);
    }
  }
  log(`  + 盘点单 ${stocktakes} 张`);

  log('\n完成。到「采购单 A / 销售单 E / 加工单 B / 盘点 / 库存数量」页刷新即可看到数据。');
}

main().catch((error) => {
  console.error('种子失败：', error.message);
  process.exitCode = 1;
});
