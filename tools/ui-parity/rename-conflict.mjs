/**
 * 浏览器回归：#565 公司改名 409 的三组场景。
 *
 * 为什么必须用浏览器：缺陷全部长在「刷新返回这一刻的 React 状态」上——
 *   1. 409 之后页面会 `refetch()` 列表（真实网络往返，有几百毫秒到几秒）；
 *   2. 用户在这段时间里继续往名称框里敲字，或者干脆关掉这个弹窗去改另一家；
 *   3. 刷新返回时若把请求发出那一刻的草稿 / 提示写回 state，新敲的字被旧文本盖掉，
 *      或者 A 的冲突提示串到 B 的弹窗里（2026-12-04 独立验收实测）。
 * 纯函数单测只能证明合并规则对，证明不了「写回的是刷新返回时的草稿」和「结果只认发起它的会话」。
 *
 * 三组场景：
 *   S1 同一弹窗：刷新期间继续输入 → 输入不被覆盖；提示含服务端现名/版本/服务端返回；
 *      点「重试」用当前草稿 + 最新版本提交 → 200，公司码不变，列表显示新名字。
 *   S2 A 冲突后切到 B：A 的刷新还没回来就关掉 A、打开 B 输入 → B 草稿不变、A 的提示不串入、无自动重试。
 *   S3 关闭后重新打开 A：旧会话的结果不能改动新弹窗（草稿不变、无旧提示、无自动重试）。
 *
 * 做法（不造假数据、不 mock 接口）：
 *   - 界面先按列表里的旧 version 打开改名框；
 *   - 页面内直接 `fetch PATCH` 用同一份旧 version 先改一次 —— 服务端版本前进，界面仍是旧的，
 *     于是点保存必然 409（真冲突，不是伪造响应）；
 *   - 用 `page.route` 把 409 之后那次列表刷新拖住 REFETCH_DELAY_MS，在窗口里做上面三组事。
 *
 * 用法（需要一份已登录的 storageState，见 tools/ui-parity/login.mjs）：
 *   APP_BASE=http://127.0.0.1:8905 EXPECT=fixed  node tools/ui-parity/rename-conflict.mjs
 *   APP_BASE=http://127.0.0.1:8906 EXPECT=broken node tools/ui-parity/rename-conflict.mjs
 *
 * 退出码：0 通过 / 1 断言失败 / 2 缺少依赖或环境（SKIP）。跑完会把公司名还原，不留脏数据。
 */
import { existsSync, mkdirSync } from 'node:fs';

const APP_BASE = process.env.APP_BASE ?? 'http://127.0.0.1:8899';
const AUTH = process.env.AUTH ?? 'tools/ui-parity/.auth/state.json';
const EXPECT = process.env.EXPECT ?? 'fixed';
const REFETCH_DELAY_MS = Number(process.env.REFETCH_DELAY_MS ?? 4000);
const SHOT_DIR = process.env.SHOT_DIR ?? 'tools/ui-parity/.auth/shots-565';
mkdirSync(SHOT_DIR, { recursive: true });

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
const skip = (name, why) => {
  results.push({ name, ok: true, skipped: true });
  console.log(`SKIP ${name} —— ${why}`);
};

const browser = await launchChromium();
const context = await browser.newContext({
  storageState: AUTH,
  ignoreHTTPSErrors: true,
  viewport: { width: 1440, height: 1000 },
});
const page = await context.newPage();

// 只统计「界面真正发出去」的改名请求：用于证明没有自动重试。
const patches = [];
page.on('request', (request) => {
  if (request.method() === 'PATCH' && request.url().includes('/api/v1/companies/')) {
    patches.push(request.postData() ?? '');
  }
});
// 同时记状态码：用来证明第一次保存是**真 409**，不是靠提示文案推断。
const patchResponses = [];
page.on('response', (response) => {
  if (response.request().method() === 'PATCH' && response.url().includes('/api/v1/companies/')) {
    patchResponses.push({
      url: response.url(),
      status: response.status(),
      body: response.request().postData() ?? '',
    });
  }
});
// 按**完整名字**计数：'用户输入A' 是 '用户输入AXYZ' 的前缀，子串匹配会把重试那次也算进去。
const patchCountFor = (name) => patches.filter((body) => body.includes(`"name":"${name}"`)).length;

let delayNextList = false;
await page.route('**/api/v1/companies**', async (route) => {
  if (delayNextList && route.request().method() === 'GET') {
    delayNextList = false;
    await new Promise((resolve) => setTimeout(resolve, REFETCH_DELAY_MS));
  }
  await route.continue();
});

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** 隔离环境的 docker 会周期性重启，接口偶尔 502；这类抖动重试三次再说。 */
const withRetry = async (run, attempts = 8) => {
  let last;
  for (let i = 0; i < attempts; i += 1) {
    try {
      return await run();
    } catch (error) {
      last = error;
      await sleep(1500);
    }
  }
  throw last;
};

const listCompanies = () =>
  withRetry(() =>
    page.evaluate(async () => {
      const res = await fetch('/api/v1/companies?limit=100', { credentials: 'include' });
      if (!res.ok) throw new Error(`列公司失败 HTTP ${res.status}`);
      const body = await res.json();
      return body.items.map((item) => ({
        id: item.id,
        code: item.code,
        name: item.name,
        version: item.version,
      }));
    }),
  );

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
      return { status: res.status, name: body?.name ?? null, version: body?.version ?? null, code: body?.code ?? null };
    },
    [id, name, version],
  );

const input = () => page.locator('input[name="company-name"]');
const dialog = () => page.getByRole('dialog', { name: '公司改名' });
const dialogText = async () =>
  ((await dialog().textContent()) ?? '').replace(/\s+/g, ' ');

const clickDialogButton = (label) =>
  dialog().getByRole('button', { name: label, exact: true }).click();

/** 冲突提示条（Alert 组件，role="alert"）。 */
const conflictAlert = () => dialog().getByRole('alert');

/**
 * 记录提示条的真实计算样式。只看 DOM 里有没有文字是不够的：
 * 旧实现的 `.lg-alert` 在登录表单外是 `display: none`，脚本直接调 DOM
 * `button.click()` 照样能拿到 200，于是「提示和重试都看不见」被误判通过。
 */
const alertPaint = () =>
  conflictAlert().evaluate((el) => {
    const style = getComputedStyle(el);
    const box = el.getBoundingClientRect();
    return {
      display: style.display,
      visibility: style.visibility,
      opacity: style.opacity,
      background: style.backgroundColor,
      color: style.color,
      width: Math.round(box.width),
      height: Math.round(box.height),
    };
  });

/** 按公司名找到行（名字在验收过程中会变，所以用 code 定位更稳）。 */
const openRenameByCode = async (code) => {
  await page.locator('tbody tr', { hasText: code }).first().getByRole('button', { name: '改名' }).click();
  await page.waitForTimeout(250);
};

const originals = new Map();
const restore = async () => {
  try {
    const current = await listCompanies();
    for (const [id, original] of originals) {
      const row = current.find((item) => item.id === id);
      // 上一轮跑崩时可能把「·回归N」留在库里：还原前先把自己加的标记全剥掉，别把脏数据当基线。
      const strip = (name) => {
        let out = name;
        for (;;) {
          const next = out.replace(/·回归\d*$/, '');
          if (next === out) return out;
          out = next;
        }
      };
      const target = strip(original.name);
      if (row && row.name !== target) {
        const restored = await patchName(row.id, original.name, row.version);
        console.log(`CLEANUP ${row.name} → ${restored.name}（v${restored.version}）`);
      }
    }
  } catch (error) {
    console.log(`CLEANUP 失败：${error instanceof Error ? error.message : String(error)}`);
  }
};

try {
  await page.goto(`${APP_BASE}/companies`, { waitUntil: 'networkidle' });
  const before = await listCompanies();
  if (before.length < 2) throw new Error('列表里不足两家公司，S2 无法回归');
  const a = before[0];
  const b = before[1];
  originals.set(a.id, a);
  originals.set(b.id, b);

  // ══════════ S1 同一弹窗：刷新期间继续输入（#565 首版） ══════════
  const bumpA1 = await patchName(a.id, `${a.name}·回归`, a.version);
  check('S1 前置：用旧版本替服务端先改一次', 200, bumpA1.status);
  await page.reload({ waitUntil: 'networkidle' }); // 让界面重新拿到「已被别人改过」的旧版本
  const staleA = (await listCompanies()).find((item) => item.id === a.id);
  // 故意把界面数据退一格：再改一次服务端，界面列表保持刚刚加载的那一版
  const bumpA2 = await patchName(a.id, `${a.name}·回归2`, staleA.version);
  check('S1 前置：界面版本落后服务端一步', 200, bumpA2.status);

  await openRenameByCode(a.code);
  await input().fill('用户输入A');
  delayNextList = true;
  await clickDialogButton('保存');
  await page.waitForTimeout(700);
  await input().click({ timeout: 3000 }).catch(() => null);
  await input().pressSequentially('XYZ', { delay: 40 }).catch(() => null);
  check('S1 等待刷新期间输入框有第二次输入', '用户输入AXYZ', await input().inputValue());

  await page.waitForTimeout(REFETCH_DELAY_MS + 800);
  const s1Value = await input().inputValue();
  const s1Text = await dialogText();

  if (EXPECT === 'fixed') {
    const s1AlertVisible = await conflictAlert().isVisible();
    const s1RetryVisible = await dialog().getByRole('button', { name: '重试', exact: true }).isVisible();
    const s1Paint = await alertPaint();
    await page.screenshot({ path: `${SHOT_DIR}/s1-409-conflict.png` });

    check('S1 刷新返回后新输入仍在', '用户输入AXYZ', s1Value);
    check('S1 提示点名服务端现名', true, s1Text.includes('服务端现名'));
    check('S1 提示带最新版本号', true, /v\d+/.test(s1Text));
    check('S1 提示带服务端返回的冲突信息', true, s1Text.includes('服务端返回'));
    check('S1 给出「再想想」与「重试」', true, s1Text.includes('再想想') && s1Text.includes('重试'));
    const firstSave = patchResponses.find((item) => item.body.includes('"name":"用户输入A"'));
    check('S1 第一次保存返回真 409', 409, firstSave?.status ?? null);
    check('S1 409 来自正确的公司', true, firstSave?.url.includes(a.id) ?? false);
    check('S1 409 后冲突提示可见（非 display:none）', true, s1AlertVisible);
    check('S1 409 后「重试」按钮可见', true, s1RetryVisible);
    check('S1 提示条有实际尺寸', true, s1Paint.width > 0 && s1Paint.height > 0);
    check(
      'S1 提示条未被 CSS 隐藏',
      true,
      s1Paint.display !== 'none' && s1Paint.visibility !== 'hidden' && s1Paint.opacity !== '0',
    );
    console.log(`INFO S1 提示条计算样式 ${JSON.stringify(s1Paint)}`);

    // 「重试」必须用 Playwright 的 locator.click()：它自带 actionability 检查
    // （元素可见、未被遮挡、能接收指针事件），点不动就会抛错而不是假通过。
    const beforeRetry = await listCompanies();
    const retryVersion = beforeRetry.find((item) => item.id === a.id).version;
    const [retryResponse] = await Promise.all([
      page.waitForResponse(
        (response) =>
          response.request().method() === 'PATCH' &&
          response.url().includes(`/api/v1/companies/${a.id}`),
        { timeout: 15000 },
      ),
      clickDialogButton('重试'),
    ]);
    await page.waitForTimeout(1800);
    const savedA = (await listCompanies()).find((item) => item.id === a.id);
    check('S1 重试请求返回 200', 200, retryResponse.status());
    check('S1 重试请求发给正确的公司', true, retryResponse.request().url().includes(a.id));
    check('S1 重试带刷新后的 If-Match', `"${retryVersion}"`, retryResponse.request().headers()['if-match']);
    check('S1 重试后写入用户当前草稿', '用户输入AXYZ', savedA.name);
    check('S1 重试后公司码不变', a.code, savedA.code);
    check('S1 第一次保存只发一次请求', 1, patchCountFor('用户输入A'));
    check('S1 重试只发一次请求', 1, patchCountFor('用户输入AXYZ'));
    await page.screenshot({ path: `${SHOT_DIR}/s1-retry-200.png` });
  } else {
    check('S1 旧实现：刷新返回后新输入被覆盖', true, s1Value !== '用户输入AXYZ');
    await page.keyboard.press('Escape');
    await page.waitForTimeout(300);
  }

  // ══════════ S2 A 冲突后切到 B：旧会话的结果不能改新弹窗 ══════════
  const bNow = (await listCompanies()).find((item) => item.id === b.id);
  const bumpB = await patchName(b.id, `${b.name}·回归`, bNow.version);
  check('S2 前置：A 之外的第二家也被别人改过', 200, bumpB.status);
  await page.reload({ waitUntil: 'networkidle' });
  const bStale = (await listCompanies()).find((item) => item.id === b.id);
  const bumpB2 = await patchName(b.id, `${b.name}·回归2`, bStale.version);
  check('S2 前置：界面版本落后一步', 200, bumpB2.status);

  await openRenameByCode(b.code);
  await input().fill('A冲突输入');
  delayNextList = true;
  await clickDialogButton('保存');
  await page.waitForTimeout(500);

  // 刷新还没回来：关掉 B 的弹窗、打开 A、输入新名字
  await clickDialogButton('取消');
  await page.waitForTimeout(250);
  await openRenameByCode(a.code);
  await input().fill('B弹窗输入');
  await page.waitForTimeout(REFETCH_DELAY_MS + 900);

  const s2Value = await input().inputValue();
  const s2Text = await dialogText();
  check('S2 B 的草稿保持原样', 'B弹窗输入', s2Value);
  check('S2 A 的冲突提示没有串进 B 弹窗', false, s2Text.includes('服务端现名') || s2Text.includes('A冲突输入'));
  check('S2 没有自动重试', 1, patchCountFor('A冲突输入'));
  await clickDialogButton('取消');
  await page.waitForTimeout(250);

  // ══════════ S3 关闭后重新打开同一家：旧结果也不能改新弹窗 ══════════
  const aStale = (await listCompanies()).find((item) => item.id === a.id);
  const bumpA3 = await patchName(a.id, `${a.name}·回归3`, aStale.version);
  check('S3 前置：同一家又被别人改过', 200, bumpA3.status);
  await page.reload({ waitUntil: 'networkidle' });
  const aStale2 = (await listCompanies()).find((item) => item.id === a.id);
  const bumpA4 = await patchName(a.id, `${a.name}·回归4`, aStale2.version);
  check('S3 前置：界面版本落后一步', 200, bumpA4.status);

  await openRenameByCode(a.code);
  await input().fill('C关闭前输入');
  delayNextList = true;
  await clickDialogButton('保存');
  await page.waitForTimeout(500);
  await clickDialogButton('取消');
  await page.waitForTimeout(250);
  await openRenameByCode(a.code);
  await input().fill('C重开输入');
  await page.waitForTimeout(REFETCH_DELAY_MS + 900);

  const s3Value = await input().inputValue();
  const s3Text = await dialogText();
  check('S3 重开后的草稿保持原样', 'C重开输入', s3Value);
  check('S3 旧会话的提示没有出现', false, s3Text.includes('服务端现名'));
  check('S3 没有自动重试', 1, patchCountFor('C关闭前输入'));
  await clickDialogButton('取消');
  await page.waitForTimeout(250);

  // 页脚口径（#565 交互要求）
  const footer = (await page.locator('body').innerText()).replace(/\s+/g, ' ');
  check('页脚写明公司码不可修改', true, footer.includes('公司码不可修改'));
} catch (error) {
  results.push({ name: '脚本执行', ok: false, expected: 'no throw', actual: String(error) });
  console.log(`FAIL 脚本执行 —— ${error instanceof Error ? error.stack : String(error)}`);
} finally {
  await restore();
  await context.close();
  await browser.close();
}

const failed = results.filter((item) => !item.ok);
const counted = results.filter((item) => !item.skipped);
console.log(`SUMMARY expect=${EXPECT} ${counted.length - failed.length}/${counted.length} 通过`);
process.exit(failed.length === 0 ? 0 : 1);
