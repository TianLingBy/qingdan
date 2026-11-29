/**
 * 共用：启动本机已装的 Chrome / Edge（不下载 Playwright 自带浏览器）。
 * 优先 UI_PARITY_EXECUTABLE，其次按平台常见路径探测。
 */
import { existsSync } from 'node:fs';

export function resolveExecutable() {
  if (process.env.UI_PARITY_EXECUTABLE) return process.env.UI_PARITY_EXECUTABLE;
  const candidates = process.platform === 'win32'
    ? [
        `${process.env.ProgramFiles}\\Google\\Chrome\\Application\\chrome.exe`,
        `${process.env['ProgramFiles(x86)']}\\Google\\Chrome\\Application\\chrome.exe`,
        `${process.env.ProgramFiles}\\Microsoft\\Edge\\Application\\msedge.exe`,
        `${process.env['ProgramFiles(x86)']}\\Microsoft\\Edge\\Application\\msedge.exe`,
      ]
    : ['/usr/bin/google-chrome', '/usr/bin/chromium-browser', '/usr/bin/chromium'];
  return candidates.find((p) => p && existsSync(p));
}

export async function launchChromium() {
  const { chromium } = await import('playwright-core');
  return chromium.launch({ executablePath: resolveExecutable() });
}
