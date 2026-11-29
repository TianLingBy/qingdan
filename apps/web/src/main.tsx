import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { initTheme } from './lib/theme';
import './index.css';

/*
 * 主题在挂载前定一次（避免首帧闪一下暗/亮）。
 *
 * 口径见 `apps/web/src/lib/theme.ts`：偏好存 localStorage，支持「跟随系统」，
 * 写的是 `html[data-mode]`；`apps/web/src/styles/tokens-v30.css` 两种模式都重新声明了
 * 一整套变量（含桥接），所以不会被 v0.13 的同名变量按特异性抢走。
 *
 * 不要在这里再写死 `dataset.mode = 'light'`：那会让「跟随系统」永久失效，
 * 也正是 INC-2026-11-29-01 里「暗色模式不存在」的直接原因。
 */
initTheme();

const container = document.getElementById('root');
if (!container) {
  throw new Error('未找到 #root 挂载点');
}

createRoot(container).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
