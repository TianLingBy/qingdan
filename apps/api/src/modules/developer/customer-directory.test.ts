import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { createTestDatabase, type TestDatabase } from '../../testing/pglite.js';
import { listTenantDirectory, listTenantEmployees } from './customer-directory.js';

/**
 * #600 B1：只读查询的行为测试（PGlite 合成数据，无真实号码/业务单据）。
 * 证明：分页不截断 owners、无所有者客户不少、员工不串租户、手机号只回掩码、
 * tenant.version 来自真实列值而不是硬编码 1。
 */

let test: TestDatabase;
const T1 = randomUUID();
const T2 = randomUUID();
const E = {
  ownerA: randomUUID(),
  ownerDisabled: randomUUID(),
  ownerB: randomUUID(),
  member: randomUUID(),
  otherTenant: randomUUID(),
};
const phones = ['13900000101', '13900000102', '13900000103', '13900000104', '13900000105'];

async function insertEmployee(
  id: string,
  tenantId: string,
  no: string,
  name: string,
  phone: string,
  status: '在职' | '停用',
  isOwner: boolean,
) {
  await test.database.query(
    `INSERT INTO employee(id,tenant_id,employee_no,name,phone,status,is_owner,version)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
    [id, tenantId, no, name, phone, status, isOwner, no === '000001' ? 5 : 2],
  );
}

beforeAll(async () => {
  test = await createTestDatabase();
  const db = test.database;
  // 显式版本证明查询返回真实列值：T1=7、T2=2，均不是硬编码 1。
  await db.query("INSERT INTO tenant(id,name,status,version) VALUES ($1,'甲客户','启用',7)", [T1]);
  await db.query("INSERT INTO tenant(id,name,status,version) VALUES ($1,'乙客户','停用',2)", [T2]);
  await insertEmployee(E.ownerA, T1, '000001', '张老板', phones[0]!, '在职', true);
  await insertEmployee(E.ownerDisabled, T1, '000002', '李老板', phones[1]!, '停用', true);
  await insertEmployee(E.ownerB, T1, '000003', '赵老板', phones[2]!, '在职', true);
  await insertEmployee(E.member, T1, '000004', '王员工', phones[3]!, '在职', false);
  await insertEmployee(E.otherTenant, T2, '000001', '钱员工', phones[4]!, '停用', false);
});
afterAll(async () => {
  await test?.database.close();
});

it('目录每个 tenant 一行：版本来自列值，多所有者全量、无所有者为空数组', async () => {
  const page = await listTenantDirectory(test.database, { keyword: '客户' });
  expect(page.items).toHaveLength(2);
  const a = page.items.find((t) => t.tenantId === T1)!;
  const b = page.items.find((t) => t.tenantId === T2)!;
  expect(a).toMatchObject({ tenantId: T1, name: '甲客户', status: '启用', version: 7 });
  expect(b).toMatchObject({ tenantId: T2, name: '乙客户', status: '停用', version: 2 });
  expect(a.owners.map((o) => o.id).sort()).toEqual([E.ownerA, E.ownerB, E.ownerDisabled].sort());
  expect(a.owners.find((o) => o.id === E.ownerDisabled)?.status).toBe('停用');
  expect(b.owners).toEqual([]);
  // 不含明文号码与业务 customer 字段。
  const raw = JSON.stringify(page);
  for (const phone of phones) expect(raw).not.toContain(phone);
  for (const field of ['customerId', 'customerNo', 'contactPhone', 'orders', 'inventory']) {
    expect(raw).not.toContain(field);
  }
});

it('先分页 tenant 再取 owners：每页 owners 不被截断，跨页不重复', async () => {
  const first = await listTenantDirectory(test.database, { keyword: '客户', limit: 1 });
  expect(first.items).toHaveLength(1);
  expect(first.nextCursor).toBeTruthy();
  const second = await listTenantDirectory(test.database, { keyword: '客户', limit: 1, cursor: first.nextCursor! });
  expect(second.items).toHaveLength(1);
  expect(second.nextCursor).toBeNull();
  const seen = [...first.items, ...second.items];
  expect(new Set(seen.map((t) => t.tenantId))).toEqual(new Set([T1, T2]));
  for (const tenant of seen) {
    const expected = tenant.tenantId === T1 ? 3 : 0;
    expect(tenant.owners).toHaveLength(expected);
  }
});

it('员工查询强制 tenant_id：不串租户、关键词搜索、游标稳定', async () => {
  const all = await listTenantEmployees(test.database, T1, {});
  expect(all.items).toHaveLength(4);
  expect(all.items.every((e) => e.tenantId === T1)).toBe(true);
  expect(all.items.map((e) => e.id)).not.toContain(E.otherTenant);
  expect(all.items.filter((e) => e.isOwner)).toHaveLength(3);
  expect(all.items.find((e) => e.id === E.ownerA)?.version).toBe(5);
  for (const e of all.items) {
    expect(e.phoneMasked).toMatch(/^1\d{2}\*{4}\d{4}$/);
    expect(e).not.toHaveProperty('customerId');
    expect(e).not.toHaveProperty('phone');
  }
  const raw = JSON.stringify(all);
  for (const phone of phones) expect(raw).not.toContain(phone);

  const searched = await listTenantEmployees(test.database, T1, { keyword: '老板' });
  expect(searched.items.map((e) => e.name).sort()).toEqual(['张老板', '李老板', '赵老板'].sort());

  const other = await listTenantEmployees(test.database, T2, {});
  expect(other.items.map((e) => e.id)).toEqual([E.otherTenant]);
});

it('员工列表有界分页：两页不重叠且各自可续游标', async () => {
  const first = await listTenantEmployees(test.database, T1, { limit: 2 });
  expect(first.items).toHaveLength(2);
  expect(first.nextCursor).toBeTruthy();
  const second = await listTenantEmployees(test.database, T1, { limit: 2, cursor: first.nextCursor! });
  expect(second.items).toHaveLength(2);
  expect(second.nextCursor).toBeNull();
  const ids = [...first.items, ...second.items].map((e) => e.id);
  expect(new Set(ids).size).toBe(4);
  expect(ids).not.toContain(E.otherTenant);
});

// ---- 微秒精度回归：JS Date.toISOString 只保留毫秒，游标必须用数据库原始精度 ----
const T3 = randomUUID();
const MICRO_TENANTS = [randomUUID(), randomUUID(), randomUUID()];
const MICRO_EMPLOYEES = [randomUUID(), randomUUID(), randomUUID()];
// 前两条同毫秒但微秒不同（.123900Z > .123800Z）；第三条与第一条完全同时间，靠 id 兜底。
const MICRO_TIMES = ['2020-01-01T00:00:00.123900Z', '2020-01-01T00:00:00.123800Z', '2020-01-01T00:00:00.123900Z'];

beforeAll(async () => {
  const db = test.database;
  for (const [i, id] of MICRO_TENANTS.entries()) {
    await db.query('INSERT INTO tenant(id,name,status,version,created_at) VALUES ($1,$2,$3,$4,$5)', [
      id, '微秒租户' + i, '启用', 1, MICRO_TIMES[i],
    ]);
  }
  await db.query('INSERT INTO tenant(id,name,status,version) VALUES ($1,$2,$3,$4)', [T3, '微秒员工租户', '启用', 1]);
  for (const [i, id] of MICRO_EMPLOYEES.entries()) {
    await db.query(
      `INSERT INTO employee(id,tenant_id,employee_no,name,phone,status,is_owner,version,created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [id, T3, '90000' + i, '微秒员工' + i, '1370000010' + i, '在职', true, 1, MICRO_TIMES[i]],
    );
  }
});

async function walk(
  list: (cursor?: string) => Promise<{ items: { id?: string; tenantId?: string }[]; nextCursor: string | null }>,
) {
  const ids: string[] = [];
  let cursor: string | undefined;
  for (let guard = 0; guard < 10; guard++) {
    const page = await list(cursor);
    ids.push(...page.items.map((i) => (i.id ?? i.tenantId)!));
    if (!page.nextCursor) break;
    cursor = page.nextCursor;
  }
  return ids;
}

it('租户目录游标保留微秒：同毫秒不同微秒与完全同时间都不漏不重', async () => {
  const ids = await walk((cursor) => listTenantDirectory(test.database, { keyword: '微秒租户', limit: 1, cursor }));
  expect(ids).toHaveLength(3);
  expect(new Set(ids)).toEqual(new Set(MICRO_TENANTS));
});

it('员工列表游标保留微秒：同租户同毫秒不同微秒不漏不重', async () => {
  const ids = await walk((cursor) => listTenantEmployees(test.database, T3, { limit: 1, cursor }));
  expect(ids).toHaveLength(3);
  expect(new Set(ids)).toEqual(new Set(MICRO_EMPLOYEES));
});
