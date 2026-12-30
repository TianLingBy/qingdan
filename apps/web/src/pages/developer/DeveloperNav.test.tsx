import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { DeveloperNav } from './DeveloperNav';

/**
 * 统一开发者导航按真实 scopes 显示入口：
 * 业务只读（D111）也必须有 developer_business.read 才显示，不能无条件暴露。
 */
describe('DeveloperNav 导航按真实 scopes 显示', () => {
  const businessLink = /<a [^>]*href="\/developer\/business"[^>]*>业务只读<\/a>/;

  it('无身份时只显示导航壳，不显示任何受控入口或业务只读', () => {
    const html = renderToStaticMarkup(<DeveloperNav identity={null} current="accounts" />);
    expect(html).not.toContain('/developer/overview');
    expect(html).not.toContain('/developer/audit-logs');
    expect(html).not.toContain('/developer/business');
    expect(html).not.toContain('退出开发者登录');
    expect(html).not.toContain('账号安全');
  });

  it('审计单权限、目录单权限都不显示业务只读，也不显示其他无权入口', () => {
    const auditHtml = renderToStaticMarkup(
      <DeveloperNav
        identity={{ name: '审计员', scopes: ['developer_audit.read'] }}
        current="audit"
      />,
    );
    expect(auditHtml).toContain('href="/developer/audit-logs"');
    expect(auditHtml).toContain('账号安全');
    expect(auditHtml).not.toMatch(businessLink);
    expect(auditHtml).not.toContain('href="/developer"');

    const directoryHtml = renderToStaticMarkup(
      <DeveloperNav
        identity={{ name: '目录员', scopes: ['developer_customer_accounts.read'] }}
        current="customers"
      />,
    );
    expect(directoryHtml).toContain('href="/developer/customers"');
    expect(directoryHtml).not.toMatch(businessLink);
    expect(directoryHtml).not.toContain('href="/developer/overview"');
  });

  it('具备 developer_business.read 时业务只读可见且当前页高亮', () => {
    const html = renderToStaticMarkup(
      <DeveloperNav
        identity={{ name: '业务读者', scopes: ['developer_business.read'] }}
        current="business"
      />,
    );
    expect(html).toMatch(businessLink);
    expect(html).toContain('aria-current="page"');
  });

  it('全量授权时各受控入口与业务只读都可用，退出按钮可点', () => {
    const html = renderToStaticMarkup(
      <DeveloperNav
        identity={{
          name: '运维主账号',
          scopes: [
            'developer_overview.read',
            'developer_audit.read',
            'api_integration.read',
            'developer_customer_accounts.read',
            'developer_business.read',
          ],
        }}
        current="overview"
        onLogout={() => undefined}
      />,
    );
    for (const href of [
      '/developer/overview',
      '/developer/audit-logs',
      '/developer',
      '/developer/customers',
      '/developer/business',
    ]) {
      expect(html).toContain(`href="${href}"`);
    }
    expect(html).toMatch(businessLink);
    expect(html).toContain('退出开发者登录');
    expect(html).toContain('账号安全');
  });

  it('任何已登录运维身份都显示账号安全入口，无权页面入口保持隐藏', () => {
    const minimal = renderToStaticMarkup(
      <DeveloperNav identity={{ name: '最小权限运维', scopes: ['api_integration.read'] }} current="accounts" />,
    );
    expect(minimal).toContain('账号安全');
    expect(minimal).toContain('href="/developer"');
    expect(minimal).not.toContain('/developer/overview');
    expect(minimal).not.toContain('/developer/audit-logs');
    expect(minimal).not.toContain('/developer/customers');
    expect(minimal).not.toContain('/developer/business');
    const unnamedScopes = renderToStaticMarkup(
      <DeveloperNav identity={{ name: '仅身份', scopes: [] }} current="accounts" />,
    );
    expect(unnamedScopes).toContain('账号安全');
    expect(unnamedScopes).not.toContain('/developer/overview');
  });
});
