import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { EmployeeSummary, MeResult, PositionSummary } from '../../api/platform';
import { PermissionOverridePanel, describeDryRunResult } from './PermissionOverridePanel';
import { ACTION_WORDS, DOMAIN_WORDS } from './domain-words';

/**
 * 守卫「预览把服务端拒绝当通过」这个 bug（2026-12-05 审计发现）。
 *
 * 后端 dryRun 不抛错：越权 / 版本冲突会收进 **200 + {valid:false, errors}**。
 * 旧实现声明 Promise<void> 把 body 丢了，`submit(true)` 只要不抛异常就报「预览通过」。
 * 这里直接锁决策函数 `describeDryRunResult`：valid:false 必须是 error 且带上原因。
 */

const employee = {
  id: 'emp-2',
  employeeNo: '100002',
  name: '张三',
  status: '在职',
  isOwner: false,
  phoneMasked: '139****0002',
  companies: [],
} as unknown as EmployeeSummary;

const me = {
  employeeId: 'emp-1',
  scope: [{ domain: 'permission', actions: ['read', 'update'] }],
} as unknown as MeResult;

const positions: readonly PositionSummary[] = [];

describe('describeDryRunResult（预览结论必须看 valid）', () => {
  it('valid:false 一律判 error，并把 errors 里的原因带出来', () => {
    const got = describeDryRunResult({
      dryRun: true,
      valid: false,
      changes: [],
      errors: [{ code: 'SELF_ESCALATION_DENIED', message: '不能给自己加超出自身权限的动作' }],
    });
    expect(got.kind).toBe('error');
    expect(got.text).toContain('预览未通过');
    expect(got.text).toContain('不能给自己加');
    // 绝不能出现"通过"字样（除"未通过"本身）
    expect(got.text.replace('未通过', '')).not.toContain('通过');
  });

  it('valid:false 但 errors 为空时也要判 error（不能默认通过）', () => {
    const got = describeDryRunResult({ dryRun: true, valid: false, changes: [], errors: [] });
    expect(got.kind).toBe('error');
    expect(got.text).toContain('预览未通过');
  });

  it('只有 valid:true 才是通过，并报可提交条数', () => {
    const got = describeDryRunResult({
      dryRun: true,
      valid: true,
      changes: [{ domain: 'sales', action: 'read', granted: true }],
      errors: [],
    });
    expect(got.kind).toBe('ok');
    expect(got.text).toContain('预览通过');
    expect(got.text).toContain('1 项');
  });
});

describe('PermissionOverridePanel 渲染', () => {
  it('能渲染并出现权限相关文字', () => {
    const html = renderToStaticMarkup(
      <PermissionOverridePanel
        employee={employee}
        me={me}
        positions={positions}
        positionsUnavailable={false}
        onClose={() => {}}
      />,
    );
    expect(html).toContain('权限');
  });

  it('老板的权限不给编辑入口（免配全权，覆盖不生效）', () => {
    // 关键：调用者本身就是老板（全量 scope）。旧代码 `blockedOwner = isOwner && !callerIsOwner`
    // 在老板视角下算出 false，面板会给出可点入口，但后端 is_owner 分支不读覆盖 → 假功能。
    const ownerMe = {
      employeeId: 'emp-1',
      scope: DOMAIN_WORDS.map((d) => ({ domain: d.key, actions: ACTION_WORDS.map((a) => a.key) })),
    } as unknown as MeResult;
    const html = renderToStaticMarkup(
      <PermissionOverridePanel
        employee={{ ...employee, isOwner: true }}
        me={ownerMe}
        positions={positions}
        positionsUnavailable={false}
        onClose={() => {}}
      />,
    );
    expect(html).toContain('老板默认拥有全部权限');
    const disabledCount = (html.match(/disabled=""/g) ?? []).length;
    expect(disabledCount).toBeGreaterThanOrEqual(2);
  });

  it('自己也不能改自己的权限（服务端一律拒绝自我提权）', () => {
    const html = renderToStaticMarkup(
      <PermissionOverridePanel
        employee={{ ...employee, id: me.employeeId }}
        me={me}
        positions={positions}
        positionsUnavailable={false}
        onClose={() => {}}
      />,
    );
    expect(html).toContain('不能修改自己的权限');
  });
});
