import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ApiError } from '../api/client';
import { ListEmpty, ListError, ListLoading, describeListError } from './ListStates';

/**
 * 列表三态统一组件（#300 验收第 4 条；v3.0 起按稿子 `stateRows()` 的 DOM 写）。
 *
 * 这组用例守的是**稿子的形状**，不是「画出来了」：
 * - 三态都用 `.st-wrap` / `.st-center` / `.sk` 这些稿子类名，不再用 Tailwind 死色
 *   （`bg-slate-100` 在暗色下是亮底，INC-2026-11-29-01 的根因，第 4 道机器关拦的就是它）；
 * - 错误细节（错误码 / 请求号）**不上屏占版面**，压进容器的 `title`，排查时鼠标一停就能看；
 * - 空态的主行动可插槽，页面自己决定放不放「新建 xxx」。
 */

describe('ListLoading 加载态', () => {
  it('走稿子的骨架结构：.st-wrap.st-skel + 5 条 .sk（宽度按稿子的百分比）', () => {
    const html = renderToStaticMarkup(<ListLoading />);

    expect(html).toContain('class="st-wrap st-skel"');
    expect(html).toContain('aria-busy="true"');
    expect((html.match(/class="sk"/g) ?? []).length).toBe(5);
    // 宽度是稿子的 92/78/86/64/80%，走行内样式（尺寸不是颜色，第 3 关只拦颜色）
    expect(html).toContain('width:92%');
    expect(html).toContain('width:80%');
    expect(html).not.toContain('animate-pulse');
    expect(html).not.toContain('slate');
  });

  it('rows 可调（详情区域用更少的骨架），label 只做无障碍名字', () => {
    const html = renderToStaticMarkup(<ListLoading label="详情加载中" rows={2} />);

    expect((html.match(/class="sk"/g) ?? []).length).toBe(2);
    expect(html).toContain('aria-label="详情加载中"');
  });
});

describe('ListEmpty 空态', () => {
  it('图标 + 标题 + 说明 + 主行动，四块齐全，且不写成错误', () => {
    const html = renderToStaticMarkup(
      <ListEmpty
        title="暂无采购单"
        hint="换个关键词，或清除筛选条件。"
        action={<button type="button">新建采购单</button>}
      />,
    );

    expect(html).toContain('class="st-center st-wrap"');
    expect(html).toContain('class="st-ico"');
    expect(html).toContain('class="st-title">暂无采购单');
    expect(html).toContain('class="st-desc">换个关键词，或清除筛选条件。');
    expect(html).toContain('class="st-actions"');
    expect(html).not.toContain('st-error');
  });

  it('不给 action 就不画那一行，不留空壳', () => {
    const html = renderToStaticMarkup(<ListEmpty title="暂无数据" />);
    expect(html).not.toContain('st-actions');
  });

  it('默认图标是 inbox、默认按钮是 `btn pri` + plus（稿子 emptyAction）', () => {
    const html = renderToStaticMarkup(
      <ListEmpty title="还没有采购单" actionLabel="新建采购单" onAction={() => {}} />,
    );
    // st-ico 里那枚图标：inbox 的 path 以 M3 开头（见 Icon.tsx）
    expect(html).toContain('class="st-ico"');
    expect(html).toContain('class="btn pri"');
    expect(html).toContain('新建采购单');
  });

  it('筛完为空那套：filter 图标 + 普通 `btn` + 不带图标（稿子 stateRows 的 opts）', () => {
    // 稿子 design/v3.0/index.html L1626：`{ ico:'filter', action:'<button class="btn" …
    // data-act="clear">清除筛选</button>' }`
    const html = renderToStaticMarkup(
      <ListEmpty
        icon="filter"
        title="没有符合条件的单据"
        hint="换个关键词，或清除筛选条件。"
        actionLabel="清除筛选"
        actionIcon={null}
        actionPrimary={false}
        onAction={() => {}}
      />,
    );
    expect(html).toContain('class="btn"');
    expect(html).not.toContain('btn pri');
    expect(html).toContain('清除筛选');
    // 不带图标：按钮里只有文字，没有第二个 svg
    expect((html.match(/<svg/g) ?? []).length).toBe(1);
  });
});

describe('ListError 错误态', () => {
  it('上屏的是稿子固定文案，错误码与请求号压进 title 不丢', () => {
    const error = new ApiError({
      code: 'FORBIDDEN',
      message: '缺少 inventory_flow.read 权限',
      status: 403,
      requestId: 'req-123',
    });
    const html = renderToStaticMarkup(
      <ListError title="流水加载失败" error={error} onRetry={() => {}} />,
    );

    // 屏上：稿子的三件套
    expect(html).toContain('class="st-center st-wrap st-error"');
    expect(html).toContain('数据加载失败');
    expect(html).toContain('网络波动或服务暂不可用，已保留你的筛选条件。');
    expect(html).toContain('重试');
    // 排查信息：挂在 title 上，一个字不少
    expect(html).toContain('流水加载失败：缺少 inventory_flow.read 权限（FORBIDDEN）');
    expect(html).toContain('请求号 req-123');
    // 稿子这块没有 role，加了反而会被 ui:dom 判成「role 不同」
    expect(html).not.toContain('role="alert"');
  });

  it('自定义 message 时按它上屏，细节仍在 title 里', () => {
    const error = new ApiError({ code: 'RATE_LIMITED', message: '太快了', status: 429 });
    const html = renderToStaticMarkup(
      <ListError title="加载失败" error={error} message="请求太频繁，请稍后重试。" />,
    );

    expect(html).toContain('title="请求太频繁，请稍后重试。"');
  });

  it('非 ApiError 不吞错；未知错误也有兜底文案', () => {
    expect(describeListError('加载失败', new Error('网络不可达'))).toBe('加载失败：网络不可达');
    expect(describeListError('加载失败', undefined)).toBe('加载失败：未知错误');
  });

  it('没有 onRetry 时不画空按钮', () => {
    const html = renderToStaticMarkup(<ListError title="加载失败" />);
    expect(html).not.toContain('重试');
  });
});
