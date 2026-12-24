import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { StaleConflictNotice } from './StaleConflictNotice';

function render(busy?: boolean): string {
  return renderToStaticMarkup(
    <StaleConflictNotice
      version={4}
      onReloadLatest={() => {}}
      onKeepDraft={() => {}}
      busy={busy}
    />,
  );
}

describe('StaleConflictNotice', () => {
  it('说明草稿保留但尚未采用最新版本，并提供两个显式操作', () => {
    const html = render();
    expect(html).toContain('data-stale-conflict="true"');
    expect(html).toContain('最新版本 v4');
    expect(html).toContain('你的草稿仍保留，尚未采用最新版本');
    expect(html).toContain('重新读取最新版本（替换草稿）');
    expect(html).toContain('保留我的草稿，基于最新版本 v4 继续');
  });

  it('busy 时两个操作按钮都禁用', () => {
    const html = render(true);
    expect(html.match(/<button[^>]*disabled=""/g)).toHaveLength(2);
  });
});
