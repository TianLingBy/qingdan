/**
 * 浏览器回归：#565 公司改名 409 期间继续输入不能被覆盖。
 *
 * 为什么必须用浏览器：这个缺陷的全部成因都在「刷新返回这一刻的 React 状态」上——
 *   1. 409 之后页面会 `refetch()` 列表（真实网络往返，有几百毫秒到几秒）；
 *   2. 用户在这段时间里继续往名称框里敲字；
 *   3. 刷新返回时若把请求发出那一刻的草稿写回 state，新敲的字就被旧文本盖掉。
 * 纯函数单测（`CompaniesPage.test.tsx` 的 `mergeConflictIntoDraft` 四条）只能证明合并规则对，
 * 证明不了「写回的是刷新返回时的草稿」——那要真跑一次带延迟的刷新。
 *
 * 做法（不造假数据、不 mock 接口）：
 *   - 界面先按列表里的旧 version 打开改名框；
 *   - 页面内直接 `fetch PATCH` 用同一份旧 version 先改一次 —— 服务端版本前进，界面仍是旧的，
 *     于是点保存必然 409（真冲突，不是伪造响应）；
 *   - 用 `page.route` 把 409 之后那次列表刷新拖住 4 秒，在窗口内继续输入；
 *   - 断言刷新返回后输入框里仍是「第一次输入 + 窗口内输入」。
 *
 * 用法（需要一份已登录的 storageState，见 tools/ui-parity/login.mjs）：
 *   APP_BASE=http://127.0.0.1:8905 EXPECT=fixed  node tools/ui-parity/rename-conflict.mjs
 *   APP_BASE=http://127.0.0.1:8906 EXPECT=broken node tools/ui-parity/rename-conflict.mjs
 *
 * 退出码：0 通过 / 1 断言失败 / 2 缺少依赖或环境（SKIP）。
 * 跑完会把公司名还原，不留脏数据。
 */
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

const APP_BASE = process.env.APP_BASE ?? 'http://127.0.0.1:8899';
const AUTH = process.env.AUTH ?? 'tools/ui-parity/.auth/state.json';
const EXPECT = process.env.EXPECT ?? 'fixed';
const REFETCH_DELAY_MS = Number(process.env.REFETCH_DELAY_MS ?? 4000);
const FIRST_TYPING = '用户输入A';
const DURING_WAIT_TYPING = 'XYZ';

if (!existsSync(AUTH)) {
  console.log(`SKIP rename-conflict —— 没有登录态 ${AUTH}（先跑 tools/ui-parity/login.mjs）。`);
  process.exit(2);
}

let launchChromium;
try {
  ({ launchChromium } = await import('./browser.mjs'));
  await import('playwright-core');
} catch {
  console.log('SKIP rename-conflict —— 未安装 playwright-core（pnpm add -D -w playwright-core）。');
  process.exit(2);
}

const results = [];
const check = (name, expected, actual) => {
  const ok = JSON.stringify(expected) === JSON.stringify(actual);
  results.push({ name, ok, expected, actual });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name} — expected=${JSON.stringify(expected)} actual=${JSON.stringify(actual)}`);
};

const browser = await launchChromium();
const context = await browser.newContext({ storageState: AUTH, ignoreHTTPSErrors: true, viewport: { width: 1440, height: 1000 } });
const page = await context.newPage();

let delayNextList = false;
await page.route('**/api/v1/companies**', async (route) => {
  if (delayNextList && route.request().method() === 'GET') {
    delayNextList = false;
    await new Promise((r) => setTimeout(r, REFETCH_DELAY_MS));
  }
  await route.continue();
});

const listCompanies = () =>
  page.evaluate(async () => {
    const res = await fetch('/api/v1/companies?limit=100', { credentials: 'include' });
    const body = await res.json();
    return body.items.map((item) => ({ id: item.id, name: item.name, version: item.version }));
  });

const patchName = (id, name, version) =>
  page.evaluate(
    async ([companyId, nextName, ifMatch]) => {
      const res = await fetch(`/api/v1/companies/${companyId}`, {
        method: 'PATCH',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json', 'If-Match': `"${ifMatch}"` },
        body: JSON.stringify({ name: nextName }),
      });
      let body = null;
      try {
        body = await res.json();
      } catch {
        body = null;
      }
      return { status: res.status, name: body?.name ?? null, version: body?.version ?? null };
    },
    [id, name, version],
  );

const clickSave = () =>
  page.evaluate(() => {
    const button = Array.from(document.querySelectorAll('[role="dialog"] button')).find(
      (item) => item.textContent.trim() === '保存',
    );
    if (!button) throw new Error('改名弹窗里找不到「保存」');
    button.click();
  });

let original = null;
try {
  await page.goto(`${APP_BASE}/companies`, { waitUntil: 'networkidle' });
  const before = await listCompanies();
  const target = before[0];
  if (!target) throw new Error('列表里没有公司，无法回归');
  original = target;

  // 用界面里的旧 version 先改一次 → 界面数据过期，点保存必然 409（真冲突）
  const bump = await patchName(target.id, `${target.name}·回归`, target.version);
  check('前置：用旧版本替服务端先改一次', 200, bump.status);

  await page.locator('tbody tr').first().getByRole('button', { name: '改名' }).click();
  await page.waitForTimeout(250);
  const input = page.locator('input[name="company-name"]');
  await input.fill(FIRST_TYPING);

  delayNextList = true;
  await clickSave();
  await page.waitForTimeout(700);

  // 刷新被拖住 4 秒：用户在这段时间继续输入
  await input.click({ timeout: 3000 }).catch(() => null);
  await input.pressSequentially(DURING_WAIT_TYPING, { delay: 40 }).catch(() => null);
  const duringWait = await input.inputValue();
  check('等待刷新期间输入框有第二次输入', `${FIRST_TYPING}${DURING_WAIT_TYPING}`, duringWait);

  await page.waitForTimeout(REFETCH_DELAY_MS + 800);
  const afterRefetch = await input.inputValue();
  const dialogText = await page.locator('[role="dialog"]').first().innerText();

  if (EXPECT === 'fixed') {
    check('刷新返回后新输入仍在（#565）', `${FIRST_TYPING}${DURING_WAIT_TYPING}`, afterRefetch);
    check('提示里点名服务端现名并说明名字保留', true, dialogText.includes('服务端现名') && dialogText.includes('你输入的名字保留着'));
  } else {
    check('旧实现：刷新返回后新输入被覆盖（复现 #565）', true, afterRefetch !== `${FIRST_TYPING}${DURING_WAIT_TYPING}`);
  }

  // 版本若已合并到刷新返回的版本，再点一次保存应当成功
  await clickSave();
  await page.waitForTimeout(1500);
  const saved = (await listCompanies()).find((item) => item.id === target.id);
  check('第二次保存成功（版本已接上）', true, saved.version > (bump.version ?? 0));
  if (EXPECT === 'fixed') check('第二次保存写入的是用户输入', `${FIRST_TYPING}${DURING_WAIT_TYPING}`, saved.name);
} finally {
  // 还原公司名（无论断言成败），避免给隔离库留脏数据
  try {
    const current = (await listCompanies()).find((item) => item.id === original?.id);
    if (current && original && current.name !== original.name) {
      const restored = await patchName(current.id, original.name, current.version);
      console.log(`CLEANUP 公司名还原 ${current.name} → ${restored.name}（v${restored.version}）`);
    }
  } catch (error) {
    console.log(`CLEANUP 失败：${error instanceof Error ? error.message : String(error)}`);
  }
  await context.close();
  await browser.close();
}

const failed = results.filter((item) => !item.ok);
console.log(`SUMMARY expect=${EXPECT} ${results.length - failed.length}/${results.length} 通过`);
process.exit(failed.length === 0 ? 0 : 1);
