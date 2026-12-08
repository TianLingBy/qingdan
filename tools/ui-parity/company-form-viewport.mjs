// Run against the signed-in, read-only company preview. Never submit the forms.
import assert from 'node:assert/strict';
import { launchChromium } from './browser.mjs';

const url = process.argv[2];
if (!url) throw new Error('Usage: node tools/ui-parity/company-form-viewport.mjs <companies-preview-url>');
const browser = await launchChromium();
try {
  for (const viewport of [{ width: 2219, height: 1246 }, { width: 390, height: 844 }]) {
    const page = await browser.newPage({ viewport });
    await page.goto(url);
    for (const name of ['改名', '新建子公司']) {
      await page.getByRole('button', { name, exact: true }).first().click();
      const dialog = page.getByRole('dialog');
      await dialog.waitFor();
      assert(await dialog.evaluate((el) => {
        const rect = el.getBoundingClientRect();
        return el.matches(':modal') && getComputedStyle(el, '::backdrop').backdropFilter.includes('blur(')
          && Math.abs(rect.left + rect.width / 2 - innerWidth / 2) < 1
          && Math.abs(rect.top + rect.height / 2 - innerHeight / 2) < 1;
      }), name + ' must be centered in the viewport with a blurred backdrop');
      await page.keyboard.press('Escape');
      await dialog.waitFor({ state: 'detached' });
    }
    await page.close();
  }
} finally {
  await browser.close();
}
