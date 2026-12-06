import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { resolveSidebarCompanyName } from '../../layouts/AppLayout';
import { AccountMenu } from './AppShell';

describe('AppShell 账号菜单与退出登录（F2）', () => {
  it('渲染「退出登录」与「设置中心」入口，并在 loggingOut 时禁用按钮', () => {
    const onLogout = vi.fn();
    const idleHtml = renderToStaticMarkup(
      <AccountMenu
        onOpenSettings={() => {}}
        onLogout={onLogout}
        loggingOut={false}
        logoutError={null}
      />,
    );
    expect(idleHtml).toContain('设置中心');
    expect(idleHtml).toContain('退出登录');
    expect(idleHtml).toContain('结束当前会话');
    expect(idleHtml).not.toContain('disabled');

    const busyHtml = renderToStaticMarkup(
      <AccountMenu
        onLogout={onLogout}
        loggingOut
        logoutError="网络超时"
      />,
    );
    expect(busyHtml).toContain('正在退出…');
    expect(busyHtml).toContain('网络超时');
    expect(busyHtml).toContain('disabled');
  });
});

describe('AppLayout 侧栏当前公司展示（F9）', () => {
  const labels: Record<string, string> = {
    c1: '华南分公司（0001）',
    c2: '华东分公司（0002）',
  };
  const labelOf = (id: string) => labels[id] ?? id;

  it('选中具体公司时显示对应公司，而不是写死 companyIds[0]', () => {
    expect(resolveSidebarCompanyName(['c1', 'c2'], 'c2', labelOf)).toBe('华东分公司（0002）');
  });

  it('未选具体公司（全部公司）且有多家公司时显示「全部公司」，只有一家时显示那一家', () => {
    expect(resolveSidebarCompanyName(['c1', 'c2'], '', labelOf)).toBe('全部公司');
    expect(resolveSidebarCompanyName(['c1'], '', labelOf)).toBe('华南分公司（0001）');
  });
});
