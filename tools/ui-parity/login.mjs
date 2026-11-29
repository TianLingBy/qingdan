#!/usr/bin/env node
/**
 * 生成本地登录态 tools/ui-parity/.auth/state.json，供 ui:dom / ui:pixel 使用。
 *
 * 用法：
 *   node tools/ui-parity/login.mjs --phone 10000000001 --code 000000
 *
 * 验证码要先在服务端签发（E 盘演示环境：E:\qingdan-server\issue-login-code.ps1 -Phone <号> -Code 000000）。
 * 生成的文件已 gitignore，不要提交。
 */
import { mkdirSync, existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const OUT = join(HERE, '.auth', 'state.json');
const argv = process.argv.slice(2);
const opt = (n, d) => {
  const i = argv.indexOf(n);
  return i >= 0 ? argv[i + 1] : d;
};

const base = opt('--app-base', process.env.UI_PARITY_APP_BASE || 'https://qingdan.internal');
const phone = opt('--phone');
const code = opt('--code', '000000');
if (!phone) {
  console.error('用法：node tools/ui-parity/login.mjs --phone <手机号> [--code 000000] [--app-base https://…]');
  process.exit(2);
}

const { launchChromium } = await import('./browser.mjs');
const browser = await launchChromium();
const ctx = await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 1440, height: 1000 } });
const page = await ctx.newPage();
await page.goto(`${base}/login`, { waitUntil: 'networkidle' });
await page.fill('input[type="tel"], input[name="phone"]', phone);
await page.fill('input[placeholder*="验证码"], input[name="code"]', code);
await page.getByRole('button', { name: /登\s*录/ }).click();
await page.waitForURL((u) => !u.pathname.startsWith('/login'), { timeout: 20000 });
mkdirSync(dirname(OUT), { recursive: true });
await ctx.storageState({ path: OUT });
console.log(`已写入 ${OUT}（当前页 ${page.url()}）`);
await browser.close();
