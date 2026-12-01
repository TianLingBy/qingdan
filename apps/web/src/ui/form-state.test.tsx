import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { Input, Select, Field, Alert, FormGrid } from './form';
import { StateBlock, EmptyState, ErrorState, LoadingState, Skeleton } from './state';

const html = (node: React.ReactElement) => renderToStaticMarkup(node);

describe('ui/form（#510 PR-2）', () => {
  it('Input 错误态加 err 类，不写内联颜色', () => {
    const out = html(<Input value="x" onChange={() => {}} error />);
    expect(out).toContain('class="err"');
    expect(out).not.toContain('style=');
  });

  it('Field 必填星号 + 错误提示', () => {
    const out = html(<Field label="原因" required error="必填"><Input value="" onChange={() => {}} /></Field>);
    expect(out).toContain('<label');
    expect(out).toContain('必填');
  });

  it('Select 输出稿子 .sel 与选项', () => {
    const out = html(<Select value="a" onChange={() => {}} options={[{ value: 'a', label: '选项 A' }]} />);
    expect(out).toContain('class="sel"');
    expect(out).toContain('选项 A');
  });

  it('FormGrid 输出稿子 .fm，宽字段加 .w 跨列', () => {
    expect(html(<FormGrid>x</FormGrid>)).toContain('class="fm"');
    expect(html(<Field label="原因" wide><Input value="" onChange={() => {}} /></Field>)).toContain('class="w"');
  });

  it('Alert 角色 alert', () => {
    expect(html(<Alert>出错了</Alert>)).toContain('role="alert"');
  });
});

describe('ui/state（#510 PR-2）', () => {
  it('StateBlock 四个分支常驻 DOM，只靠 data-state 切换', () => {
    const out = html(<StateBlock state="empty" filled={<b>数据</b>} />);
    expect(out).toContain('data-state="empty"');
    expect(out).toContain('st-block st-filled');
    expect(out).toContain('st-block st-loading');
    expect(out).toContain('st-block st-empty');
    expect(out).toContain('st-block st-error');
  });

  it('EmptyState 用稿子默认文案', () => {
    const out = html(<EmptyState />);
    expect(out).toContain('这里还没有数据');
    expect(out).toContain('st-ico');
  });

  it('ErrorState 带重试按钮', () => {
    const out = html(<ErrorState onRetry={() => {}} />);
    expect(out).toContain('数据加载失败');
    expect(out).toContain('重试');
  });

  it('LoadingState 出 4 条骨架且宽度走 --w 变量', () => {
    const out = html(<LoadingState />);
    expect((out.match(/class="sk"/g) || []).length).toBe(4);
    expect(out).toContain('--w:');
  });

  it('Skeleton 不写死颜色', () => {
    expect(html(<Skeleton />)).not.toContain('#');
  });
});
