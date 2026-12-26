// 合成两类登录选项；不访问后端，不发送短信。验证真实画布绘制而非仅检查 CSS 类名。
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const dist = new URL('../apps/web/dist/', import.meta.url);
const executablePath = process.env.CHROMIUM_PATH ||
  ['/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome'].find(existsSync);
const browser = executablePath ? await chromium.launch({ executablePath })
  : await chromium.launch({ channel: 'msedge' }).catch(() => chromium.launch());

try {
  for (const path of ['/login', '/developer/login']) {
    const page = await browser.newPage({ reducedMotion: 'no-preference' });
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await page.route('**/*', (route) => {
      const request = route.request();
      const url = new URL(request.url());
      if (request.method() !== 'GET' || url.origin !== 'http://127.0.0.1:4173') {
        errors.push('非预期请求：' + url.pathname);
        return route.abort();
      }
      if (url.pathname.startsWith('/api/')) {
        return url.pathname.endsWith('/login-options')
          ? route.fulfill({ json: { passwordLoginEnabled: path === '/login' } })
          : route.fulfill({ status: 401, json: { code: 'UNAUTHORIZED', message: '未登录' } });
      }
      const name = url.pathname.startsWith('/assets/') ? url.pathname.slice(1) : 'index.html';
      return route.fulfill({ path: fileURLToPath(new URL(name, dist)) });
    });
    await page.addInitScript(() => {
      window.framesDrawn = window.rings = 0;
      const ctx = CanvasRenderingContext2D.prototype;
      for (const key of ['clearRect', 'arc']) {
        const draw = ctx[key];
        ctx[key] = function (...args) {
          if (this.canvas.closest('.lg-interactive-stage')) {
            if (key === 'clearRect') window.framesDrawn++;
            if (key === 'arc' && args[2] > 12) window.rings++;
          }
          return draw.apply(this, args);
        };
      }
    });
    await page.goto('http://127.0.0.1:4173' + path);
    const canvas = page.locator('.lg-interactive-stage .meteor-bg canvas');
    await canvas.waitFor({ state: 'visible' });
    await page.reload();
    await canvas.waitFor({ state: 'visible' });
    await page.waitForFunction(() => window.framesDrawn > 3);
    await page.mouse.click(20, 20);
    await page.waitForFunction(() => window.rings > 0);
    for (const source of ['system', 'settings']) {
      if (source === 'system') await page.emulateMedia({ reducedMotion: 'reduce' });
      else await page.evaluate(() => { document.documentElement.dataset.motion = 'reduced'; });
      await page.waitForTimeout(200);
      await page.evaluate(() => { window.framesDrawn = window.rings = 0; });
      await page.mouse.click(30, 30);
      await page.waitForTimeout(350);
      assert.deepEqual(await page.evaluate(() => [window.framesDrawn, window.rings]), [0, 0],
        path + ' ' + source + ' 减弱动效时应停在静态星点，不响应点击爆发');
      if (source === 'system') await page.emulateMedia({ reducedMotion: 'no-preference' });
      else await page.evaluate(() => { document.documentElement.dataset.motion = 'standard'; });
      await page.waitForFunction(() => window.framesDrawn > 3);
      assert.equal(await page.evaluate(() => window.rings), 0, '恢复时不应重放静默期间的点击');
    }
    assert.deepEqual(errors, []);
    await page.close();
    console.log('PASS', path, '首载、刷新、点击、系统和本机动效偏好、恢复');
  }
} finally {
  await browser.close();
}
