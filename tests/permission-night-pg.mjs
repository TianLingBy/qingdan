// 权限夜班真实验收：隔离 PostgreSQL 18（低权 qingdan_app / qingdan_writer_login）+ 实际构建 API + Vite + 真实浏览器。
// 只使用合成租户/员工，不连接任何真实库、不输出手机号/密码/Cookie。
// 运行前需已对专用库 qingdan_perm_night 执行迁移并创建低权登录角色；
// 环境变量：QINGDAN_PERMISSION_ADMIN_DB / QINGDAN_PERMISSION_APP_DB / QINGDAN_PERMISSION_WRITER_DB
// 可选：QINGDAN_PERMISSION_API_PORT（默认 3100）、QINGDAN_PERMISSION_WEB_PORT（默认 5174）、CHROMIUM_PATH。
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import {
  BUSINESS_DOMAIN_KEYS,
  DEVELOPER_ONLY_DOMAIN_KEYS,
} from '../packages/contracts/dist/index.js';
import { buildApp } from '../apps/api/dist/app.js';
import { loadConfig } from '../apps/api/dist/platform/config.js';
import { createPgDatabase } from '../apps/api/dist/platform/db/client.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const ADMIN_URL = process.env.QINGDAN_PERMISSION_ADMIN_DB;
const APP_URL = process.env.QINGDAN_PERMISSION_APP_DB;
const WRITER_URL = process.env.QINGDAN_PERMISSION_WRITER_DB;
assert.ok(ADMIN_URL && APP_URL && WRITER_URL, '缺少 QINGDAN_PERMISSION_*_DB 环境变量');
for (const url of [ADMIN_URL, APP_URL, WRITER_URL]) {
  assert.equal(new URL(url).pathname, '/qingdan_perm_night', '只允许在专用隔离库 qingdan_perm_night 运行');
}

const API_PORT = Number(process.env.QINGDAN_PERMISSION_API_PORT ?? '3100');
const WEB_PORT = Number(process.env.QINGDAN_PERMISSION_WEB_PORT ?? '5174');
const API = `http://127.0.0.1:${API_PORT}`;
const WEB = `http://127.0.0.1:${WEB_PORT}`;
const PUBLIC_BASE_URL = WEB;

const adminConn = createPgDatabase(ADMIN_URL);
const appConn = createPgDatabase(APP_URL);
const writerConn = createPgDatabase(WRITER_URL);
const adminDb = adminConn.database;
const appDb = appConn.database;
const writerDb = writerConn.database;

// 合成 fixture。
const T1 = randomUUID();
const T2 = randomUUID();
const CA = randomUUID();
const CB = randomUUID();
const P_ZERO = randomUUID();
const P_TEMPLATE = randomUUID();
const P_VIEW = randomUUID();
const OWNER = randomUUID();
const E1 = randomUUID();
const E2 = randomUUID();
const E3 = randomUUID();
const E4 = randomUUID();
const E5 = randomUUID();
const E6 = randomUUID();
const OTHER_EMP = randomUUID();
const PRODUCT = randomUUID();
const BATCH = randomUUID();
const stamp = String(Date.now()).slice(-7);
const phone = (n) => `139${String(n).padStart(1, '0')}${stamp}`.slice(0, 11);
const PHONES = {
  owner: phone(1),
  e1: phone(2),
  e2: phone(3),
  e3: phone(4),
  e4: phone(5),
  e5: phone(6),
  e6: phone(7),
  other: phone(8),
};
const NAMES = {
  owner: '合成权限主账号',
  e1: '合成员工一',
  e2: '合成员工二',
  e3: '合成员工三',
  e4: '合成员工四',
  e5: '合成员工五',
  e6: '合成员工六',
};

let app;
let vite;
let browser;
const checks = [];
function check(name, condition, detail = '') {
  if (!condition) throw new Error(`CHECK_FAILED ${name}${detail ? `: ${detail}` : ''}`);
  checks.push(name);
}

function cookieOf(response, name) {
  const list = response.headers.getSetCookie?.() ?? [response.headers.get('set-cookie')].filter(Boolean);
  for (const item of list) if (item.startsWith(`${name}=`)) return item.split(';')[0];
  return '';
}

async function api(path, { method = 'GET', body, cookie, headers = {} } = {}) {
  const res = await fetch(WEB + path, {
    method,
    headers: {
      origin: PUBLIC_BASE_URL,
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(cookie ? { cookie } : {}),
      ...headers,
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  let json = null;
  const text = await res.text();
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { res, status: res.status, json, text, headers: res.headers };
}

async function waitForHttp(url, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.ok) return;
    } catch {}
    await delay(300);
  }
  throw new Error(`服务未启动：${url}`);
}

async function login(phoneValue, prefix) {
  const res = await api('/api/v1/auth/login', {
    method: 'POST',
    body: { phone: phoneValue, code: '000000' },
    headers: { 'x-request-id': `req-perm-night-${prefix}` },
  });
  const cookie = cookieOf(res.res, 'qingdan_session');
  assert.equal(res.status, 200, `登录失败 ${prefix}: ${res.status}`);
  assert.ok(cookie.startsWith('qingdan_session='), `未收到员工会话 cookie: ${prefix}`);
  return cookie;
}

async function addSessionCookie(context, cookie) {
  const first = cookie.split(';')[0];
  const idx = first.indexOf('=');
  const name = first.slice(0, idx);
  const value = first.slice(idx + 1);
  await context.addCookies([{ name, value, url: WEB, httpOnly: true, sameSite: 'Lax' }]);
}

try {
  // 0) 低权身份确认。
  const appIdentity = (await appDb.query(
    `SELECT current_user AS u, rolsuper, rolbypassrls,
            has_function_privilege(current_user,
              'developer_create_customer_full(uuid,uuid,text,text,text,text,text,text)','EXECUTE') AS writer_fn
       FROM pg_roles WHERE rolname = current_user`,
  )).rows[0];
  check('app-role-low-priv', appIdentity.u === 'qingdan_app' && appIdentity.rolsuper === false && appIdentity.rolbypassrls === false && appIdentity.writer_fn === false);
  const writerIdentity = (await writerDb.query(
    `SELECT current_user AS u, rolsuper, rolbypassrls,
            pg_has_role(current_user, 'qingdan_tenant_writer', 'MEMBER') AS member
       FROM pg_roles WHERE rolname = current_user`,
  )).rows[0];
  check('writer-role-low-priv', writerIdentity.u === 'qingdan_writer_login' && writerIdentity.rolsuper === false && writerIdentity.rolbypassrls === false && writerIdentity.member === true);
  const pgVersion = (await adminDb.query("SELECT current_setting('server_version_num')::int AS n")).rows[0].n;
  check('pg18', pgVersion >= 180000 && pgVersion < 190000);

  // 1) 合成 fixture：独立租户 T1（1 老板 + 6 零授权员工，两个零权限岗位/两个公司）+ 另一租户 T2。
  await adminDb.query(`INSERT INTO tenant (id, name, status) VALUES ($1, '合成权限夜班企业', '启用'), ($2, '合成权限别户', '启用')`, [T1, T2]);
  await adminDb.query(`INSERT INTO company (id, tenant_id, name, code) VALUES ($1, $3, '合成甲公司', '0001'), ($2, $3, '合成乙公司', '0002')`, [CA, CB, T1]);
  await adminDb.query(
    `INSERT INTO position (id, tenant_id, name, kind, is_system, scope, status, preset_key)
     VALUES ($1, $3, '零权限岗', '自定义', false, '租户级', '启用', NULL),
            ($2, $3, '权限模板岗', '自定义', false, '租户级', '启用', NULL),
            ($4, $3, '看价保留岗', '自定义', false, '租户级', '启用', NULL)`,
    [P_ZERO, P_TEMPLATE, T1, P_VIEW],
  );
  await adminDb.query(
    `INSERT INTO position_permission (tenant_id, position_id, domain, action, granted)
     VALUES ($1, $2, 'inventory_qty', 'read', true),
            ($1, $2, 'inventory_qty', 'view_price', true)`,
    [T1, P_VIEW],
  );
  const employees = [
    [OWNER, '000001', PHONES.owner, NAMES.owner, true, null, null],
    [E1, '000002', PHONES.e1, NAMES.e1, false, CA, P_ZERO],
    [E2, '000003', PHONES.e2, NAMES.e2, false, CA, P_TEMPLATE],
    [E3, '000004', PHONES.e3, NAMES.e3, false, CA, P_ZERO],
    [E4, '000005', PHONES.e4, NAMES.e4, false, CA, P_ZERO],
    [E5, '000006', PHONES.e5, NAMES.e5, false, CA, P_ZERO],
    [E6, '000007', PHONES.e6, NAMES.e6, false, CB, P_ZERO],
  ];
  for (const [id, no, ph, name, isOwner] of employees) {
    await adminDb.query(
      `INSERT INTO employee (id, tenant_id, employee_no, phone, name, status, is_owner)
       VALUES ($1, $2, $3, $4, $5, '在职', $6)`,
      [id, T1, no, ph, name, isOwner],
    );
  }
  for (const [id, companyId, positionId] of [
    [E1, CA, P_ZERO],
    [E2, CA, P_TEMPLATE],
    [E3, CA, P_ZERO],
    [E4, CA, P_ZERO],
    [E5, CA, P_ZERO],
    [E6, CB, P_ZERO],
  ]) {
    await adminDb.query(
      `INSERT INTO employee_company_position (tenant_id, employee_id, company_id, position_id)
       VALUES ($1, $2, $3, $4)`,
      [T1, id, companyId, positionId],
    );
  }
  await adminDb.query(
    `INSERT INTO employee (id, tenant_id, employee_no, phone, name, status, is_owner)
     VALUES ($1, $2, '000001', $3, '合成别户员工', '在职', false)`,
    [OTHER_EMP, T2, PHONES.other],
  );
  await adminDb.query(
    `INSERT INTO product (id, tenant_id, company_id, product_no, name, aliases, unit)
     VALUES ($1, $2, $3, 'PERM-P1', '合成权限批次商品', '{}', '件')`,
    [PRODUCT, T1, CA],
  );
  await adminDb.query(
    `INSERT INTO inventory_batch
       (id, tenant_id, company_id, product_id, batch_no, locked_unit_cost,
        inbound_qty, referenced_qty, in_transit_qty, pending_execution_qty, custodian_id)
     VALUES ($1, $2, $3, $4, 'PERM-B1', '12.34', '10', '0', '0', '0', $5)`,
    [BATCH, T1, CA, PRODUCT, OWNER],
  );

  // 2) 实际构建 API（低权连接）+ Vite dev 代理 + 真实浏览器。
  const config = loadConfig({
    NODE_ENV: 'development',
    PORT: String(API_PORT),
    HOST: '127.0.0.1',
    DATABASE_URL: APP_URL,
    DEVELOPER_TENANT_WRITE_DATABASE_URL: WRITER_URL,
    LOG_LEVEL: 'silent',
    LOGIN_DEV_CODE: '000000',
    LOGIN_CODE_PEPPER: 'synthetic-permission-night-pepper',
    LOGIN_CODE_TTL_MINUTES: '5',
    SESSION_TTL_DAYS: '1',
    APP_TIMEZONE: 'Asia/Shanghai',
    PUBLIC_BASE_URL,
    TRUST_PROXY: 'false',
  });
  app = buildApp({
    config,
    database: appDb,
    tenantWriteDatabase: writerDb,
    logger: false,
  });
  await app.listen({ host: '127.0.0.1', port: API_PORT });
  vite = spawn(
    process.execPath,
    [join(ROOT, 'apps/web/node_modules/vite/bin/vite.js'), '--host', '127.0.0.1', '--port', String(WEB_PORT)],
    {
      cwd: join(ROOT, 'apps/web'),
      stdio: 'ignore',
      env: { ...process.env, WEB_API_PROXY_TARGET: API },
    },
  );
  await waitForHttp(`${WEB}/login`);

  const ownerCookie = await login(PHONES.owner, 'owner');
  const empCookies = {
    e1: await login(PHONES.e1, 'e1'),
    e2: await login(PHONES.e2, 'e2'),
    e3: await login(PHONES.e3, 'e3'),
    e4: await login(PHONES.e4, 'e4'),
    e5: await login(PHONES.e5, 'e5'),
    e6: await login(PHONES.e6, 'e6'),
  };

  // 3) 初始权限面：老板业务全权（不含开发者域）、六员工零授权、跨租户/菜单边界。
  const ownerMe = await api('/api/v1/auth/me', { cookie: ownerCookie });
  check('owner-me-200', ownerMe.status === 200);
  const ownerDomains = ownerMe.json.scope.map((entry) => entry.domain).sort();
  check('owner-business-full-scope', JSON.stringify(ownerDomains) === JSON.stringify([...BUSINESS_DOMAIN_KEYS].sort()));
  check('owner-no-developer-domains', DEVELOPER_ONLY_DOMAIN_KEYS.every((d) => !ownerDomains.includes(d)));
  check('owner-all-companies', ownerMe.json.companyIds.includes(CA) && ownerMe.json.companyIds.includes(CB));
  for (const [key, id, expectedCompanies] of [
    ['e1', E1, [CA]],
    ['e2', E2, [CA]],
    ['e3', E3, [CA]],
    ['e4', E4, [CA]],
    ['e5', E5, [CA]],
    ['e6', E6, [CB]],
  ]) {
    const me = await api('/api/v1/auth/me', { cookie: empCookies[key] });
    check(`zero-scope-${key}`, me.status === 200 && Array.isArray(me.json.scope) && me.json.scope.length === 0);
    check(`company-isolation-${key}`, JSON.stringify([...me.json.companyIds].sort()) === JSON.stringify(expectedCompanies));
  }
  const e6Me = await api('/api/v1/auth/me', { cookie: empCookies.e6 });
  check('e6-no-ca', !e6Me.json.companyIds.includes(CA));

  const emptyRead = await api(`/api/v1/employees/${E1}/permissions`, { cookie: ownerCookie });
  check('get-empty-overrides', emptyRead.status === 200 && JSON.stringify(emptyRead.json) === JSON.stringify({ items: [] }));
  const e1InitialEtag = emptyRead.headers.get('etag');
  check('get-empty-overrides-etag', /^"\d+"$/.test(e1InitialEtag ?? ''));
  check('get-anon-401', (await api(`/api/v1/employees/${E1}/permissions`)).status === 401);
  check('get-employee-403', (await api(`/api/v1/employees/${E1}/permissions`, { cookie: empCookies.e1 })).status === 403);
  check(
    'patch-employee-403',
    (await api(`/api/v1/employees/${E1}/permissions`, {
      method: 'PATCH',
      cookie: empCookies.e1,
      body: { overrides: [{ domain: 'sales', action: 'read', granted: true }] },
    })).status === 403,
  );
  check(
    'get-cross-tenant-404',
    (await api(`/api/v1/employees/${OTHER_EMP}/permissions`, { cookie: ownerCookie })).status === 404,
  );
  check(
    'patch-cross-tenant-404',
    (await api(`/api/v1/employees/${OTHER_EMP}/permissions`, {
      method: 'PATCH',
      cookie: ownerCookie,
      body: { overrides: [{ domain: 'sales', action: 'read', granted: true }] },
    })).status === 404,
  );

  // 4) 岗位权限为空时给个人授权 + 强版本冲突 + 撤销（同一会话 /auth/me 立即变化）。
  const firstPatch = await api(`/api/v1/employees/${E1}/permissions`, {
    method: 'PATCH',
    cookie: ownerCookie,
    headers: { 'if-match': e1InitialEtag },
    body: { overrides: [{ domain: 'sales', action: 'view_price', granted: true }] },
  });
  check('individual-grant-empty-position-204', firstPatch.status === 204);
  const e1Version = firstPatch.headers.get('etag');
  check('patch-etag-present', typeof e1Version === 'string' && /^"\d+"$/.test(e1Version) && e1Version !== e1InitialEtag);
  const e1Read = await api(`/api/v1/employees/${E1}/permissions`, { cookie: ownerCookie });
  check('get-readback-view-price', e1Read.status === 200 && JSON.stringify(e1Read.json.items) === JSON.stringify([{ domain: 'sales', action: 'view_price', granted: true }]));
  check('get-etag-present', /^"\d+"$/.test(e1Read.headers.get('etag') ?? ''));
  const e1Me = await api('/api/v1/auth/me', { cookie: empCookies.e1 });
  check('same-session-view-price-only', JSON.stringify(e1Me.json.scope) === JSON.stringify([{ domain: 'sales', actions: ['view_price'] }]));
  const stale = await api(`/api/v1/employees/${E1}/permissions`, {
    method: 'PATCH',
    cookie: ownerCookie,
    headers: { 'if-match': e1InitialEtag },
    body: { overrides: [{ domain: 'sales', action: 'view_price', granted: true }] },
  });
  // 使用已被推进的旧 ETag 必须 409，不落库。
  check('stale-if-match-409', stale.status === 409, `got ${stale.status}`);
  const stillRead = await api(`/api/v1/employees/${E1}/permissions`, { cookie: ownerCookie });
  check('conflict-no-side-effect', stillRead.status === 200 && stillRead.json.items.length === 1);
  const revoke = await api(`/api/v1/employees/${E1}/permissions`, {
    method: 'PATCH',
    cookie: ownerCookie,
    body: { overrides: [{ domain: 'sales', action: 'view_price', granted: false }] },
  });
  check('individual-revoke-204', revoke.status === 204);
  check('revoke-empty-readback', JSON.stringify((await api(`/api/v1/employees/${E1}/permissions`, { cookie: ownerCookie })).json) === JSON.stringify({ items: [] }));
  check('same-session-revoke-empty', (await api('/api/v1/auth/me', { cookie: empCookies.e1 })).json.scope.length === 0);

  // 初读 ETag → B 修改 → A 首次提交（带初读 ETag）必须 409，不得静默覆盖。
  const e6Before = await api(`/api/v1/employees/${E6}/permissions`, { cookie: ownerCookie });
  const e6ReadEtag = e6Before.headers.get('etag');
  check('get-e6-etag', e6Before.status === 200 && /^"\d+"$/.test(e6ReadEtag ?? ''));
  const e6BWrite = await api(`/api/v1/employees/${E6}/permissions`, {
    method: 'PATCH',
    cookie: ownerCookie,
    body: { overrides: [{ domain: 'sales', action: 'read', granted: true }] },
  });
  check('e6-b-modify-204', e6BWrite.status === 204);
  const e6StaleFirst = await api(`/api/v1/employees/${E6}/permissions`, {
    method: 'PATCH',
    cookie: ownerCookie,
    headers: { 'if-match': e6ReadEtag },
    body: { overrides: [{ domain: 'audit', action: 'read', granted: true }] },
  });
  check('first-submit-stale-etag-409', e6StaleFirst.status === 409);
  const e6AfterConflict = await api(`/api/v1/employees/${E6}/permissions`, { cookie: ownerCookie });
  check(
    'e6-conflict-no-overwrite',
    e6AfterConflict.status === 200 &&
      e6AfterConflict.json.items.length === 1 &&
      e6AfterConflict.json.items[0].domain === 'sales' &&
      e6AfterConflict.json.items[0].action === 'read',
  );
  await api(`/api/v1/employees/${E6}/permissions`, {
    method: 'PATCH',
    cookie: ownerCookie,
    body: { overrides: [{ domain: 'sales', action: 'read', granted: false }] },
  });
  check('e6-cleanup-empty', JSON.stringify((await api(`/api/v1/employees/${E6}/permissions`, { cookie: ownerCookie })).json) === JSON.stringify({ items: [] }));

  // 5) 岗位模板授权 → 绑定员工生效、其他员工不受影响；改名不改变权限；个人覆盖加/减。
  const positionsBefore = await api('/api/v1/positions', { cookie: ownerCookie });
  const templateBefore = positionsBefore.json?.items?.find((position) => position.id === P_TEMPLATE);
  const zeroBefore = positionsBefore.json?.items?.find((position) => position.id === P_ZERO);
  const viewPriceBefore = positionsBefore.json?.items?.find((position) => position.id === P_VIEW);
  check('position-get-before', positionsBefore.status === 200 && templateBefore !== undefined);
  check('position-get-empty-template', zeroBefore !== undefined && JSON.stringify(zeroBefore.actions) === JSON.stringify([]));
  check(
    'position-get-existing-viewprice',
    viewPriceBefore !== undefined &&
      viewPriceBefore.actions.some((entry) => entry.domain === 'inventory_qty' && entry.actions.includes('view_price')),
  );
  const posUpdate = await api(`/api/v1/positions/${P_TEMPLATE}`, {
    method: 'PATCH',
    cookie: ownerCookie,
    headers: { 'if-match': `"${templateBefore.version}"` },
    body: { actions: [{ domain: 'inventory_qty', actions: ['read', 'export'] }] },
  });
  check(
    'position-update-200',
    posUpdate.status === 200 && posUpdate.headers.get('etag') === `"${templateBefore.version + 1}"`,
  );
  const e2Me = await api('/api/v1/auth/me', { cookie: empCookies.e2 });
  check('position-grant-applies-e2', JSON.stringify(e2Me.json.scope) === JSON.stringify([{ domain: 'inventory_qty', actions: ['export', 'read'] }]));
  check('position-grant-not-e1', (await api('/api/v1/auth/me', { cookie: empCookies.e1 })).json.scope.length === 0);
  const posRename = await api(`/api/v1/positions/${P_TEMPLATE}`, {
    method: 'PATCH',
    cookie: ownerCookie,
    headers: { 'if-match': posUpdate.headers.get('etag') },
    body: { name: '权限模板岗改名' },
  });
  check('position-rename-200', posRename.status === 200);
  check('position-rename-keeps-scope', JSON.stringify((await api('/api/v1/auth/me', { cookie: empCookies.e2 })).json.scope) === JSON.stringify(e2Me.json.scope));
  const subtract = await api(`/api/v1/employees/${E2}/permissions`, {
    method: 'PATCH',
    cookie: ownerCookie,
    body: { overrides: [{ domain: 'inventory_qty', action: 'export', granted: false }] },
  });
  check('override-subtract-204', subtract.status === 204);
  check('override-subtract-e2', JSON.stringify((await api('/api/v1/auth/me', { cookie: empCookies.e2 })).json.scope) === JSON.stringify([{ domain: 'inventory_qty', actions: ['read'] }]));
  const addBack = await api(`/api/v1/employees/${E2}/permissions`, {
    method: 'PATCH',
    cookie: ownerCookie,
    body: { overrides: [{ domain: 'inventory_qty', action: 'export', granted: true }] },
  });
  check('override-addback-204', addBack.status === 204);
  check('override-addback-baseline-deletes', JSON.stringify((await api(`/api/v1/employees/${E2}/permissions`, { cookie: ownerCookie })).json) === JSON.stringify({ items: [] }));
  check('override-addback-restores', JSON.stringify((await api('/api/v1/auth/me', { cookie: empCookies.e2 })).json.scope) === JSON.stringify(e2Me.json.scope));

  // 6) 看价 / 导出 / 经手人分别授权（真实接口，不互相放大）。
  const grant = async (employeeId, overrides) => {
    const r = await api(`/api/v1/employees/${employeeId}/permissions`, {
      method: 'PATCH',
      cookie: ownerCookie,
      body: { overrides },
    });
    assert.equal(r.status, 204, `授权失败 ${employeeId}: ${r.status}`);
  };
  await grant(E3, [
    { domain: 'inventory_qty', action: 'read', granted: true },
    { domain: 'inventory_qty', action: 'view_price', granted: true },
  ]);
  await grant(E4, [
    { domain: 'inventory_qty', action: 'read', granted: true },
    { domain: 'inventory_qty', action: 'export', granted: true },
  ]);
  await grant(E5, [{ domain: 'purchase', action: 'view_handler', granted: true }]);

  const batchesE3 = await api(`/api/v1/inventory/batches?companyId=${CA}`, { cookie: empCookies.e3 });
  const batchesE4 = await api(`/api/v1/inventory/batches?companyId=${CA}`, { cookie: empCookies.e4 });
  const rowE3 = batchesE3.json?.items?.find((row) => row.id === BATCH);
  const rowE4 = batchesE4.json?.items?.find((row) => row.id === BATCH);
  check('view-price-granted-cost-visible', batchesE3.status === 200 && rowE3 && Number(rowE3.lockedUnitCost) === 12.34, JSON.stringify({ status: batchesE3.status, body: batchesE3.text.slice(0, 300) }));
  check('view-price-missing-cost-masked', batchesE4.status === 200 && rowE4 && rowE4.lockedUnitCost === null, JSON.stringify({ status: batchesE4.status, body: batchesE4.text.slice(0, 300) }));
  check('export-without-export-403', (await api('/api/v1/inventory/batches/export', { cookie: empCookies.e3 })).status === 403);
  const exportE4 = await api('/api/v1/inventory/batches/export', { cookie: empCookies.e4 });
  check('export-granted-200', exportE4.status === 200 && String(exportE4.headers.get('content-type')).includes('text/csv'));
  const e5Me = await api('/api/v1/auth/me', { cookie: empCookies.e5 });
  check('view-handler-granted-scope', JSON.stringify(e5Me.json.scope) === JSON.stringify([{ domain: 'purchase', actions: ['view_handler'] }]));
  const e4Me = await api('/api/v1/auth/me', { cookie: empCookies.e4 });
  check('view-handler-not-leaked', !e4Me.json.scope.some((e) => e.domain === 'purchase'));
  check(
    'developer-domain-override-422',
    (await api(`/api/v1/employees/${E1}/permissions`, {
      method: 'PATCH',
      cookie: ownerCookie,
      body: { overrides: [{ domain: 'developer_customer_accounts', action: 'read', granted: true }] },
    })).status === 422,
  );

  // 7) 真实浏览器：老板权限面板 GET 读回 / UI 保存后刷新仍可见 / 空覆盖文案；员工同会话菜单授予与撤销。
  const browserPath =
    process.env.CHROMIUM_PATH ||
    ['C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].find((p) => existsSync(p));
  browser = await chromium.launch(browserPath ? { executablePath: browserPath, headless: true } : { channel: 'msedge', headless: true });

  const ownerContext = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await addSessionCookie(ownerContext, ownerCookie);
  const ownerPage = await ownerContext.newPage();
  await ownerPage.goto(`${WEB}/employees`, { waitUntil: 'networkidle' });
  await ownerPage.getByText(NAMES.e1).first().waitFor({ timeout: 15000 });
  const openPanel = async (name) => {
    await ownerPage
      .getByRole('row', { name: new RegExp(name) })
      .getByRole('button', { name: '权限' })
      .click();
    await ownerPage.getByRole('heading', { name: new RegExp(`权限覆盖 · ${name}`) }).waitFor({ timeout: 8000 });
  };
  const closePanel = async () => {
    await ownerPage.getByRole('button', { name: '关闭', exact: true }).click();
  };
  await openPanel(NAMES.e1);
  await ownerPage.getByText('暂无覆盖').waitFor({ timeout: 8000 });
  check('browser-empty-overrides', (await ownerPage.getByText('暂无覆盖').count()) === 1);

  // 浏览器内真实保存一条覆盖（操作日志·查），断言服务端读回与刷新仍在。
  await ownerPage.locator('tbody tr').filter({ hasText: '操作日志' }).locator('button').first().click();
  await ownerPage.getByText('已勾选 1 项').waitFor({ timeout: 5000 });
  await ownerPage.getByRole('button', { name: '保存覆盖' }).click();
  await ownerPage.getByText('已保存 1 项覆盖').waitFor({ timeout: 8000 });
  await ownerPage.getByText('操作日志·查 加').waitFor({ timeout: 5000 });
  check('browser-ui-save-readback', (await ownerPage.getByText('操作日志·查 加').count()) >= 1);
  const e1AfterUi = await api(`/api/v1/employees/${E1}/permissions`, { cookie: ownerCookie });
  check('browser-ui-save-server-persisted', e1AfterUi.status === 200 && e1AfterUi.json.items.some((x) => x.domain === 'audit' && x.action === 'read' && x.granted === true));
  await ownerPage.reload({ waitUntil: 'networkidle' });
  await ownerPage.getByText(NAMES.e1).first().waitFor({ timeout: 15000 });
  await openPanel(NAMES.e1);
  await ownerPage.getByText('操作日志·查 加').waitFor({ timeout: 8000 });
  check('browser-refresh-persists', (await ownerPage.getByText('操作日志·查 加').count()) >= 1);
  check('browser-source-is-server', (await ownerPage.getByText(/来源：服务端/).count()) >= 1);

  // 真实浏览器初读 ETag → B 修改 → A 首次点保存：必须显示版本冲突并重读最新（不能静默覆盖）。
  const bModify = await api(`/api/v1/employees/${E1}/permissions`, {
    method: 'PATCH',
    cookie: ownerCookie,
    body: { overrides: [{ domain: 'sales', action: 'read', granted: true }] },
  });
  check('browser-b-modify-204', bModify.status === 204);
  const browserConflictRequests = [];
  ownerPage.on('request', (request) => {
    if (request.method() === 'PATCH' && request.url().includes(`/employees/${E1}/permissions`)) {
      browserConflictRequests.push(request.headers()['if-match'] ?? null);
    }
  });
  await ownerPage.locator('aside tbody tr').filter({ hasText: '商品' }).locator('button').first().click();
  await ownerPage.getByText('已勾选 1 项').waitFor({ timeout: 5000 });
  await ownerPage.getByRole('button', { name: '保存覆盖' }).click();
  await ownerPage.getByText(/版本冲突/).waitFor({ timeout: 8000 });
  await ownerPage.getByText('销售单·查 加').waitFor({ timeout: 8000 });
  check('browser-conflict-message', (await ownerPage.getByText(/版本冲突/).count()) >= 1);
  check('browser-conflict-reloaded-b-item', (await ownerPage.getByText('销售单·查 加').count()) >= 1);
  check('browser-conflict-not-false-success', (await ownerPage.getByText('已保存 1 项覆盖').count()) === 0);
  check(
    'browser-conflict-first-patch-sent-etag',
    browserConflictRequests.length === 1 && typeof browserConflictRequests[0] === 'string' && browserConflictRequests[0].startsWith('"'),
    JSON.stringify(browserConflictRequests),
  );
  await closePanel();
  await ownerContext.close();

  // 员工同会话：初始无库存/权限菜单；授予 = 菜单出现；撤销 = 菜单消失（同 cookie，仅刷新）。
  const empContext = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await addSessionCookie(empContext, empCookies.e1);
  const empPage = await empContext.newPage();
  await empPage.goto(`${WEB}/workbench`, { waitUntil: 'networkidle' });
  await empPage.locator('nav').first().waitFor({ timeout: 15000 });
  check('browser-menu-hidden-initially', (await empPage.locator('nav a[href="/inventory"]').count()) === 0 && (await empPage.locator('nav a[href="/permissions"]').count()) === 0);
  await grant(E1, [
    { domain: 'inventory_qty', action: 'read', granted: true },
    { domain: 'permission', action: 'read', granted: true },
  ]);
  const e1MenuMe = await api('/api/v1/auth/me', { cookie: empCookies.e1 });
  check('same-session-menu-grant-api', e1MenuMe.json.scope.some((e) => e.domain === 'inventory_qty' && e.actions.includes('read')) && e1MenuMe.json.scope.some((e) => e.domain === 'permission' && e.actions.includes('read')));
  await empPage.reload({ waitUntil: 'networkidle' });
  await empPage.locator('nav').first().waitFor({ timeout: 15000 });
  await empPage.locator('nav a[href="/inventory"]').first().waitFor({ state: 'attached', timeout: 8000 });
  check('browser-menu-appears-in-same-session', (await empPage.locator('nav a[href="/inventory"]').count()) > 0 && (await empPage.locator('nav a[href="/permissions"]').count()) > 0);
  await api(`/api/v1/employees/${E1}/permissions`, {
    method: 'PATCH',
    cookie: ownerCookie,
    body: {
      overrides: [
        { domain: 'inventory_qty', action: 'read', granted: false },
        { domain: 'permission', action: 'read', granted: false },
      ],
    },
  });
  const e1MenuAfter = await api('/api/v1/auth/me', { cookie: empCookies.e1 });
  check('same-session-menu-revoke-api', !e1MenuAfter.json.scope.some((e) => e.domain === 'inventory_qty') && !e1MenuAfter.json.scope.some((e) => e.domain === 'permission'));
  await empPage.reload({ waitUntil: 'networkidle' });
  await empPage.locator('nav').first().waitFor({ timeout: 15000 });
  await empPage.waitForLoadState('networkidle');
  check('browser-menu-disappears-after-revoke', (await empPage.locator('nav a[href="/inventory"]').count()) === 0 && (await empPage.locator('nav a[href="/permissions"]').count()) === 0);
  await empContext.close();

  // 只读合成员工 E3：employee.read + permission.read（无 update）→ 可查看个人覆盖、不能写。
  await grant(E3, [
    { domain: 'employee', action: 'read', granted: true },
    { domain: 'permission', action: 'read', granted: true },
  ]);
  const e3Me = await api('/api/v1/auth/me', { cookie: empCookies.e3 });
  check(
    'read-only-e3-scope',
    e3Me.json.scope.some((e) => e.domain === 'employee' && e.actions.includes('read')) &&
      e3Me.json.scope.some((e) => e.domain === 'permission' && e.actions.includes('read')) &&
      !e3Me.json.scope.some((e) => e.domain === 'permission' && e.actions.includes('update')),
  );
  const e3PatchForbidden = await api(`/api/v1/employees/${E1}/permissions`, {
    method: 'PATCH',
    cookie: empCookies.e3,
    body: { overrides: [{ domain: 'sales', action: 'read', granted: true }] },
  });
  check('read-only-e3-patch-403', e3PatchForbidden.status === 403);
  const readOnlyContext = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await addSessionCookie(readOnlyContext, empCookies.e3);
  const readOnlyPage = await readOnlyContext.newPage();
  const readOnlyPatches = [];
  readOnlyPage.on('request', (request) => {
    if (request.method() === 'PATCH' || request.method() === 'PUT' || request.method() === 'POST') {
      readOnlyPatches.push(`${request.method()} ${new URL(request.url()).pathname}`);
    }
  });
  await readOnlyPage.goto(`${WEB}/employees`, { waitUntil: 'networkidle' });
  await readOnlyPage.getByText(NAMES.e1).first().waitFor({ timeout: 15000 });
  await readOnlyPage
    .getByRole('row', { name: new RegExp(NAMES.e1) })
    .getByRole('button', { name: '权限' })
    .click();
  await readOnlyPage.getByRole('heading', { name: new RegExp(`权限覆盖 · ${NAMES.e1}`) }).waitFor({ timeout: 8000 });
  await readOnlyPage.getByText('只读：缺少 permission.update').waitFor({ timeout: 8000 });
  await readOnlyPage.getByText('操作日志·查 加').waitFor({ timeout: 8000 });
  await readOnlyPage.getByText('销售单·查 加').waitFor({ timeout: 8000 });
  check('browser-read-only-can-view-overrides', (await readOnlyPage.getByText('操作日志·查 加').count()) >= 1 && (await readOnlyPage.getByText('销售单·查 加').count()) >= 1);
  check('browser-read-only-no-empty', (await readOnlyPage.getByText('暂无覆盖').count()) === 0);
  check('browser-read-only-cells-disabled', (await readOnlyPage.locator('aside tbody button:disabled').count()) > 0);
  check('browser-read-only-save-disabled', await readOnlyPage.getByRole('button', { name: '保存覆盖' }).isDisabled());
  await readOnlyPage.getByRole('button', { name: '保存覆盖' }).click({ force: true }).catch(() => undefined);
  await readOnlyPage.waitForLoadState('networkidle');
  check('browser-read-only-no-write-request', readOnlyPatches.length === 0, JSON.stringify(readOnlyPatches));
  await readOnlyContext.close();

  // 两窗口真实 PG/浏览器：同事 E2 先读同版 → A 保存 → B 首次保存 409 不覆盖 → B 刷新重提成功 → A 刷新复核。
  const ownerCookie2 = await login(PHONES.owner, 'owner2');
  const windowA = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const windowB = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await addSessionCookie(windowA, ownerCookie);
  await addSessionCookie(windowB, ownerCookie2);
  const pageA = await windowA.newPage();
  const pageB = await windowB.newPage();
  const ifMatchesA = [];
  const ifMatchesB = [];
  pageA.on('request', (request) => {
    if (request.method() === 'PATCH' && request.url().includes(`/employees/${E2}/permissions`)) {
      ifMatchesA.push(request.headers()['if-match'] ?? null);
    }
  });
  pageB.on('request', (request) => {
    if (request.method() === 'PATCH' && request.url().includes(`/employees/${E2}/permissions`)) {
      ifMatchesB.push(request.headers()['if-match'] ?? null);
    }
  });
  const openEmployeePanel = async (page) => {
    await page.goto(`${WEB}/employees`, { waitUntil: 'networkidle' });
    await page.getByText(NAMES.e2).first().waitFor({ timeout: 15000 });
    await page
      .getByRole('row', { name: new RegExp(NAMES.e2) })
      .getByRole('button', { name: '权限' })
      .click();
    await page.getByRole('heading', { name: new RegExp(`权限覆盖 · ${NAMES.e2}`) }).waitFor({ timeout: 8000 });
  };
  await openEmployeePanel(pageA);
  await pageA.getByText('暂无覆盖').waitFor({ timeout: 8000 });
  await openEmployeePanel(pageB);
  await pageB.getByText('暂无覆盖').waitFor({ timeout: 8000 });
  // A 先保存 audit.read。
  await pageA.locator('aside tbody tr').filter({ hasText: '操作日志' }).locator('button').first().click();
  await pageA.getByRole('button', { name: '保存覆盖' }).click();
  await pageA.getByText('已保存 1 项覆盖').waitFor({ timeout: 8000 });
  await pageA.getByText('操作日志·查 加').waitFor({ timeout: 8000 });
  const e2AfterA = await api(`/api/v1/employees/${E2}/permissions`, { cookie: ownerCookie });
  check('two-window-realpg-a-persisted', e2AfterA.status === 200 && e2AfterA.json.items.length === 1 && e2AfterA.json.items[0].domain === 'audit');
  // B 仍持初读 ETag，首次保存必须 409 且不覆盖 A。
  await pageB.locator('aside tbody tr').filter({ hasText: '商品' }).locator('button').first().click();
  await pageB.getByRole('button', { name: '保存覆盖' }).click();
  await pageB.getByText(/版本冲突/).first().waitFor({ timeout: 8000 });
  await pageB.getByText('操作日志·查 加').waitFor({ timeout: 8000 });
  const e2AfterConflict = await api(`/api/v1/employees/${E2}/permissions`, { cookie: ownerCookie });
  check(
    'two-window-realpg-b-first-409-no-overwrite',
    ifMatchesB.length === 1 &&
      typeof ifMatchesB[0] === 'string' &&
      ifMatchesB[0] === ifMatchesA[0] &&
      e2AfterConflict.json.items.length === 1 &&
      e2AfterConflict.json.items[0].domain === 'audit',
    JSON.stringify({ ifMatchesA, ifMatchesB, items: e2AfterConflict.json }),
  );
  // B 刷新复核后重提：带新 ETag，合并 A 的覆盖。
  await pageB.getByRole('button', { name: '保存覆盖' }).click();
  await pageB.getByText('已保存 1 项覆盖').waitFor({ timeout: 8000 });
  await pageB.getByText('商品·查 加').waitFor({ timeout: 8000 });
  const e2AfterRetry = await api(`/api/v1/employees/${E2}/permissions`, { cookie: ownerCookie });
  check(
    'two-window-realpg-b-retry-merges',
    ifMatchesB.length === 2 &&
      typeof ifMatchesB[1] === 'string' &&
      ifMatchesB[1] !== ifMatchesB[0] &&
      e2AfterRetry.json.items.length === 2 &&
      e2AfterRetry.json.items.some((item) => item.domain === 'audit') &&
      e2AfterRetry.json.items.some((item) => item.domain === 'product'),
    JSON.stringify({ ifMatchesA, ifMatchesB, items: e2AfterRetry.json }),
  );
  check(
    'two-window-realpg-no-versionless-patch',
    [...ifMatchesA, ...ifMatchesB].every((value) => typeof value === 'string' && /^"\d+"$/.test(value)),
  );
  // A 刷新复核看到双方覆盖。
  await pageA.reload({ waitUntil: 'networkidle' });
  await pageA.getByText(NAMES.e2).first().waitFor({ timeout: 15000 });
  await pageA
    .getByRole('row', { name: new RegExp(NAMES.e2) })
    .getByRole('button', { name: '权限' })
    .click();
  await pageA.getByText('操作日志·查 加').waitFor({ timeout: 8000 });
  await pageA.getByText('商品·查 加').waitFor({ timeout: 8000 });
  check('two-window-realpg-a-refresh-sees-both', (await pageA.getByText('操作日志·查 加').count()) >= 1 && (await pageA.getByText('商品·查 加').count()) >= 1);
  await windowA.close();
  await windowB.close();

  // 首次 GET pending：真实浏览器/真实后端，可控延迟挂起 E4 覆盖读取，断言保存被禁用且零 PATCH；释放后按 GET ETag 保存成功。
  const pendingContext = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await addSessionCookie(pendingContext, ownerCookie);
  const pendingPage = await pendingContext.newPage();
  let pendingHeld = false;
  let releasePending = () => {};
  let pendingArrivedResolve = () => {};
  const pendingGate = new Promise((resolve) => {
    releasePending = resolve;
  });
  const pendingArrived = new Promise((resolve) => {
    pendingArrivedResolve = resolve;
  });
  const pendingPatches = [];
  await pendingPage.route(`**/api/v1/employees/${E4}/permissions`, async (route) => {
    const request = route.request();
    // Vite dev 下 React StrictMode 可能让首次 GET 发出两次（首次被清理中止）；挂起所有首次读取直到释放。
    if (request.method() === 'GET') {
      pendingHeld = true;
      pendingArrivedResolve();
      await pendingGate;
    }
    await route.continue();
  });
  pendingPage.on('request', (request) => {
    if (request.method() === 'PATCH' && request.url().includes(`/employees/${E4}/permissions`)) {
      pendingPatches.push({ ifMatch: request.headers()['if-match'] ?? null });
    }
  });
  await pendingPage.goto(`${WEB}/employees`, { waitUntil: 'networkidle' });
  await pendingPage.getByText(NAMES.e4).first().waitFor({ timeout: 15000 });
  await pendingPage
    .getByRole('row', { name: new RegExp(NAMES.e4) })
    .getByRole('button', { name: '权限' })
    .click();
  await pendingPage.getByRole('heading', { name: new RegExp(`权限覆盖 · ${NAMES.e4}`) }).waitFor({ timeout: 8000 });
  await pendingArrived;
  await pendingPage.getByText('版本读取中').waitFor({ timeout: 8000 });
  await pendingPage.locator('aside tbody tr').filter({ hasText: '操作日志' }).locator('button').first().click();
  await pendingPage.getByText('已勾选 1 项').waitFor({ timeout: 5000 });
  check('pending-realpg-save-disabled', await pendingPage.getByRole('button', { name: '保存覆盖' }).isDisabled());
  await pendingPage.getByRole('button', { name: '保存覆盖' }).click({ force: true }).catch(() => undefined);
  await pendingPage.waitForTimeout(250);
  check('pending-realpg-zero-patch', pendingPatches.length === 0, JSON.stringify(pendingPatches));
  releasePending();
  await pendingPage.getByText('版本读取中').waitFor({ state: 'detached', timeout: 8000 });
  await pendingPage.waitForFunction(() => {
    const button = [...document.querySelectorAll('button')].find((el) => el.textContent?.trim() === '保存覆盖');
    return button instanceof HTMLButtonElement && !button.disabled;
  });
  await pendingPage.getByRole('button', { name: '保存覆盖' }).click();
  await pendingPage.getByText('已保存 1 项覆盖').waitFor({ timeout: 8000 });
  await pendingPage.getByText('操作日志·查 加').waitFor({ timeout: 8000 });
  const e4AfterPending = await api(`/api/v1/employees/${E4}/permissions`, { cookie: ownerCookie });
  check(
    'pending-realpg-save-uses-etag',
    pendingPatches.length === 1 &&
      typeof pendingPatches[0].ifMatch === 'string' &&
      /^"\d+"$/.test(pendingPatches[0].ifMatch) &&
      e4AfterPending.json.items.some((item) => item.domain === 'audit' && item.action === 'read'),
    JSON.stringify({ pendingPatches, items: e4AfterPending.json }),
  );
  await pendingContext.close();

  // 岗位模板看价只读：既有 view_price 保留、改其它动作成功、空模板不凭空加看价、删光可写动作提示且不提交。
  const viewPriceContext = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await addSessionCookie(viewPriceContext, ownerCookie);
  const viewPricePage = await viewPriceContext.newPage();
  const viewPricePatchBodies = [];
  viewPricePage.on('request', (request) => {
    if (request.method() === 'PATCH' && request.url().includes('/api/v1/positions/')) {
      viewPricePatchBodies.push(request.postDataJSON());
    }
  });
  await viewPricePage.goto(`${WEB}/permissions`, { waitUntil: 'networkidle' });
  await viewPricePage.getByText('看价保留岗').first().waitFor({ timeout: 15000 });
  await viewPricePage.locator('.seg button').filter({ hasText: '看价保留岗' }).click();
  await viewPricePage
    .locator('[data-cell="inventory_qty|view_price"]')
    .waitFor({ state: 'visible', timeout: 8000 });
  check(
    'realpg-viewprice-readonly-display',
    (await viewPricePage.locator('[data-cell="inventory_qty|view_price"]').evaluate((el) => el.className.includes('yes') && el.hasAttribute('disabled'))) &&
      ((await viewPricePage.locator('[data-cell="inventory_qty|view_price"]').getAttribute('title')) ?? '').includes('看价只读'),
  );
  await viewPricePage.locator('[data-cell="inventory_qty|create"]').click();
  await viewPricePage.getByRole('button', { name: '保存', exact: true }).click();
  await viewPricePage.getByText('岗位模板已保存').waitFor({ timeout: 8000 });
  await viewPricePage
    .locator('[data-cell="inventory_qty|create"]')
    .evaluate((el) => el.className.includes('yes'));
  const positionsAfterView = await api('/api/v1/positions', { cookie: ownerCookie });
  const viewPriceAfter = positionsAfterView.json?.items?.find((position) => position.id === P_VIEW);
  const zeroAfterView = positionsAfterView.json?.items?.find((position) => position.id === P_ZERO);
  check(
    'realpg-viewprice-update-preserves',
    viewPricePatchBodies.length === 1 &&
      !viewPricePatchBodies[0].actions.some((entry) => entry.actions.includes('view_price')) &&
      viewPriceAfter?.actions.find((entry) => entry.domain === 'inventory_qty')?.actions.includes('view_price') === true &&
      viewPriceAfter?.actions.find((entry) => entry.domain === 'inventory_qty')?.actions.includes('create') === true,
    JSON.stringify({ patches: viewPricePatchBodies, viewPriceAfter }),
  );
  check('realpg-empty-template-remains-no-viewprice', JSON.stringify(zeroAfterView?.actions) === JSON.stringify([]));
  // 刷新后看价仍为只读保留；删光可写动作只提示、不提交。
  await viewPricePage.reload({ waitUntil: 'networkidle' });
  await viewPricePage.getByText('看价保留岗').first().waitFor({ timeout: 15000 });
  await viewPricePage.locator('.seg button').filter({ hasText: '看价保留岗' }).click();
  await viewPricePage.locator('[data-cell="inventory_qty|create"]').waitFor({ state: 'visible', timeout: 8000 });
  check(
    'realpg-viewprice-persists-after-reload',
    await viewPricePage.locator('[data-cell="inventory_qty|view_price"]').evaluate((el) => el.className.includes('yes') && el.hasAttribute('disabled')),
  );
  await viewPricePage.locator('[data-cell="inventory_qty|create"]').click();
  await viewPricePage.locator('[data-cell="inventory_qty|read"]').click();
  await viewPricePage.getByText(/岗位模板至少保留一项可写动作/).waitFor({ timeout: 5000 });
  check(
    'realpg-viewprice-last-action-blocked',
    await viewPricePage.getByRole('button', { name: '保存', exact: true }).isDisabled(),
  );
  await viewPricePage.getByRole('button', { name: '保存', exact: true }).click({ force: true }).catch(() => undefined);
  await viewPricePage.waitForTimeout(200);
  check('realpg-viewprice-last-action-no-patch', viewPricePatchBodies.length === 1);
  await viewPriceContext.close();

  // 默认首行不点标签直接编辑 + 外部窗口并发修改：草稿绑定初读版本，首次保存 409 不覆盖；明确重读最新后重编重试成功。
  const positionsDefault = await api('/api/v1/positions', { cookie: ownerCookie });
  const firstPosition = positionsDefault.json?.items?.[0];
  check('realpg-default-first-from-api', positionsDefault.status === 200 && firstPosition !== undefined);
  const defaultContext = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await addSessionCookie(defaultContext, ownerCookie);
  const defaultPage = await defaultContext.newPage();
  const defaultPatches = [];
  defaultPage.on('request', (request) => {
    if (request.method() === 'PATCH' && request.url().includes('/api/v1/positions/')) {
      defaultPatches.push({ ifMatch: request.headers()['if-match'] ?? null });
    }
  });
  await defaultPage.goto(`${WEB}/permissions`, { waitUntil: 'networkidle' });
  await defaultPage.getByText(firstPosition.name).first().waitFor({ timeout: 15000 });
  check(
    'realpg-default-first-active',
    ((await defaultPage.locator('.seg button.on').textContent()) ?? '').includes(firstPosition.name),
  );
  await defaultPage.locator('[data-cell="audit|read"]').click();
  await defaultPage.getByRole('button', { name: '保存', exact: true }).waitFor({ timeout: 8000 });
  // 另一窗口改同一岗位（加 customer.read），把服务端版本推进 1。
  const merged = new Map(
    firstPosition.actions.map((entry) => [entry.domain, entry.actions.filter((action) => action !== 'view_price')]),
  );
  merged.set('customer', [...new Set([...(merged.get('customer') ?? []), 'read'])]);
  const externalActions = [...merged.entries()]
    .filter(([, actions]) => actions.length > 0)
    .map(([domain, actions]) => ({ domain, actions }));
  const externalPatch = await api(`/api/v1/positions/${firstPosition.id}`, {
    method: 'PATCH',
    cookie: ownerCookie,
    headers: { 'if-match': `"${firstPosition.version}"` },
    body: { actions: externalActions },
  });
  const externalEtag = externalPatch.headers.get('etag');
  check(
    'realpg-default-external-conflict-setup',
    externalPatch.status === 200 && externalEtag === `"${firstPosition.version + 1}"`,
  );
  await defaultPage.getByRole('button', { name: '保存', exact: true }).click();
  await defaultPage.getByText(/版本冲突/).waitFor({ timeout: 8000 });
  await defaultPage.getByText(/重新读取最新模板/).waitFor({ timeout: 8000 });
  await defaultPage.waitForFunction(
    () => document.querySelector('[data-cell="customer|read"]')?.className.includes('yes'),
  );
  const positionsAfterConflict = await api('/api/v1/positions', { cookie: ownerCookie });
  const defaultAfterConflict = positionsAfterConflict.json?.items?.find((p) => p.id === firstPosition.id);
  check(
    'realpg-default-conflict-no-overwrite',
    defaultPatches.length === 1 &&
      defaultPatches[0].ifMatch === `"${firstPosition.version}"` &&
      defaultAfterConflict?.version === firstPosition.version + 1 &&
      defaultAfterConflict?.actions.find((entry) => entry.domain === 'customer')?.actions.includes('read') === true &&
      !(defaultAfterConflict?.actions.find((entry) => entry.domain === 'audit')?.actions.includes('read') ?? false),
    JSON.stringify({ defaultPatches, defaultAfterConflict }),
  );
  check(
    'realpg-default-conflict-draft-cleared',
    (await defaultPage.getByRole('button', { name: '保存', exact: true }).count()) === 0 &&
      !(await defaultPage.locator('[data-cell="audit|read"]').evaluate((el) => el.className.includes('yes'))),
  );
  // 明确重读最新后重新编辑并保存：带最新版本，双方改动合并。
  await defaultPage.locator('[data-cell="audit|read"]').click();
  await defaultPage.getByRole('button', { name: '保存', exact: true }).click();
  await defaultPage.getByText('岗位模板已保存').waitFor({ timeout: 8000 });
  await defaultPage
    .getByRole('button', { name: '保存', exact: true })
    .waitFor({ state: 'detached', timeout: 8000 });
  const positionsAfterDefault = await api('/api/v1/positions', { cookie: ownerCookie });
  const defaultAfterRetry = positionsAfterDefault.json?.items?.find((p) => p.id === firstPosition.id);
  check(
    'realpg-default-retry-merges',
    defaultPatches.length === 2 &&
      defaultPatches[1].ifMatch === externalEtag &&
      defaultAfterRetry?.version === firstPosition.version + 2 &&
      defaultAfterRetry?.actions.find((entry) => entry.domain === 'audit')?.actions.includes('read') === true &&
      defaultAfterRetry?.actions.find((entry) => entry.domain === 'customer')?.actions.includes('read') === true,
    JSON.stringify({ defaultPatches, defaultAfterRetry }),
  );
  await defaultContext.close();

  console.log(JSON.stringify({ ok: true, checks: checks.length, checksList: checks }));
  console.log('PERMISSION_NIGHT_PG_PASS');
} finally {
  await browser?.close().catch(() => undefined);
  await app?.close().catch(() => undefined);
  if (vite && process.platform === 'win32') {
    spawnSync('taskkill', ['/pid', String(vite.pid), '/T', '/F'], { stdio: 'ignore' });
  }
  vite?.kill();
  if (vite) await delay(200);
  await appConn.database.close().catch(() => undefined);
  await writerConn.database.close().catch(() => undefined);
  await adminConn.database.close().catch(() => undefined);
}
