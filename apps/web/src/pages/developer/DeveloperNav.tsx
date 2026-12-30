import { useEffect, useState } from 'react';
import {
  canEnterDeveloperConsole,
  canReadDeveloperAudit,
  canReadDeveloperOverview,
} from '../../lib/developer-access';
import { Alert, Button, Card, CardHeader } from '../../ui';
import { canReadCustomerDirectory, canReadDeveloperBusiness } from './developer-ops-rules';
import { DeveloperSecurityPanel } from './DeveloperSecurityPanel';
import './DeveloperOps.css';

/**
 * 开发者后台统一中文导航（仅私有页面使用，不进员工壳/公共导航）。
 *
 * 只按真实开发者 scopes 决定显示哪些入口；不发起任何数据请求。
 * D111 业务只读入口同样必须有 developer_business.read 才显示，目标页与后端守卫保持不变。
 */

export interface DeveloperNavIdentity {
  readonly id?: string;
  readonly name: string;
  readonly scopes: readonly string[];
}

export type DeveloperNavCurrent = 'overview' | 'audit' | 'accounts' | 'customers' | 'business';

export interface DeveloperNavProps {
  readonly identity?: DeveloperNavIdentity | null;
  readonly current: DeveloperNavCurrent;
  readonly onLogout?: () => void;
  readonly loggingOut?: boolean;
}

function linkClass(active: boolean): string {
  return active ? 'dev-nav__link is-active' : 'dev-nav__link';
}

export function DeveloperNav({ identity, current, onLogout, loggingOut = false }: DeveloperNavProps) {
  const [securityOpen, setSecurityOpen] = useState(false);
  const scopes = identity?.scopes;
  const identityKey = identity
    ? `${identity.id ?? ''}|${identity.name}|${identity.scopes.join(',')}`
    : 'anonymous';

  useEffect(() => {
    // 身份变化即关闭面板并由 key 卸载重建，清空密码/动态码/新恢复码等敏感状态。
    setSecurityOpen(false);
  }, [identityKey]);

  const beginLogout = () => {
    setSecurityOpen(false);
    onLogout?.();
  };
  const items: { key: DeveloperNavCurrent; label: string; href: string }[] = [];
  if (canReadDeveloperOverview(scopes)) {
    items.push({ key: 'overview', label: '工作台', href: '/developer/overview' });
  }
  if (canReadDeveloperAudit(scopes)) {
    items.push({ key: 'audit', label: '审计', href: '/developer/audit-logs' });
  }
  if (canEnterDeveloperConsole(scopes)) {
    items.push({ key: 'accounts', label: '管理员名册', href: '/developer' });
  }
  if (canReadCustomerDirectory(scopes)) {
    items.push({ key: 'customers', label: '客户目录', href: '/developer/customers' });
  }
  if (canReadDeveloperBusiness(scopes)) {
    items.push({ key: 'business', label: '业务只读', href: '/developer/business' });
  }

  return (
    <nav className="dev-nav" aria-label="开发者后台导航">
      <div className="dev-nav__brand">
        <span className="dev-nav__mark" aria-hidden>轻</span>
        <span>开发者后台</span>
      </div>
      <div className="dev-nav__links">
        {items.map((item) => (
          <a
            key={item.key}
            className={linkClass(item.key === current)}
            href={item.href}
            aria-current={item.key === current ? 'page' : undefined}
          >
            {item.label}
          </a>
        ))}
      </div>
      <div className="dev-nav__right">
        {identity && (
          <Button variant="sm" onClick={() => setSecurityOpen(true)}>
            账号安全
          </Button>
        )}
        {identity && (
          <span className="dev-nav__user" title="当前开发者身份">
            {identity.name}
          </span>
        )}
        {identity && onLogout && (
          <Button variant="sm" disabled={loggingOut} onClick={beginLogout}>
            {loggingOut ? '退出中…' : '退出开发者登录'}
          </Button>
        )}
      </div>
      {securityOpen && identity && (
        <DeveloperSecurityPanel
          key={identityKey}
          identityName={identity.name}
          onClose={() => setSecurityOpen(false)}
        />
      )}
    </nav>
  );
}

export interface DeveloperLogoutScreenProps {
  readonly status: 'pending' | 'failed';
  readonly message?: string | null;
  readonly onRetry: () => void;
}

/**
 * 开发者退出未确认期间的唯一界面：立即替换原页面内容，隔离旧数据。
 * 失败时只保留警告与手动「重试退出」，不展示任何原页面操作，也不自动重送请求。
 */
export function DeveloperLogoutScreen({ status, message, onRetry }: DeveloperLogoutScreenProps) {
  return (
    <div className="main">
      <div className="scroll">
        <main className="page">
          <Card>
            <CardHeader title="开发者退出" hint="独立开发者会话" />
            <div className="dev-ops__rows">
              {status === 'pending' ? (
                <>
                  <p className="dev-ops__row-label">正在退出开发者登录…</p>
                  <p className="dev-ops__muted">正在等待服务端确认退出，确认前请勿离开设备。</p>
                </>
              ) : (
                <>
                  <Alert kind="bad">{message ?? '未确认退出，请勿离开设备。请检查网络后重试退出。'}</Alert>
                  <p className="dev-ops__muted">
                    当前页面已清空旧数据；退出请求不会自动重试，请确认网络或服务状态后手动重试。
                  </p>
                  <div>
                    <Button variant="pri" onClick={onRetry}>重试退出</Button>
                  </div>
                </>
              )}
            </div>
          </Card>
        </main>
      </div>
    </div>
  );
}
