import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ICON_NAMES, Icon, iconPath } from './Icon';

/**
 * v3.0 图标组件（#443 第 0 步，2026-11-29 补齐到设计稿全集）。
 *
 * 数量断言写 **58**：`design/v3.0/index.html:731-762` 的 `IC` 对象一共 58 枚。
 * 第一版只搬了 `四态与组件对照-给repo.md` §五 里带 path 的 23 枚（分页/库龄/流水类型/密钥…），
 * 结果 35 枚「页面图标 + 顶栏 + 按钮 + 空态」全缺 —— 谁做外壳都只能自造或用 emoji，
 * 这是「外壳做出来不像」的一层原因。现在按稿子逐字补齐，名字与 `#i-<name>` 一一对应。
 */
describe('Icon 图标组件', () => {
  it('清单里有 58 枚且没有重名', () => {
    expect(ICON_NAMES).toHaveLength(58);
    expect(new Set(ICON_NAMES).size).toBe(58);
  });

  it('每一枚都有非空 path，且都从绝对坐标起笔', () => {
    for (const name of ICON_NAMES) {
      const d = iconPath(name);
      expect(d.length).toBeGreaterThan(0);
      // 稿子的 path 全部以 M 开头；出现别的起笔多半是抄串行了
      expect(d.startsWith('M')).toBe(true);
    }
  });

  it('渲染出与稿子一致的 SVG 规格：24 视窗、currentColor、1.6 描边、默认 18px', () => {
    const html = renderToStaticMarkup(<Icon name="pencil" />);

    expect(html).toContain('viewBox="0 0 24 24"');
    expect(html).toContain('fill="none"');
    expect(html).toContain('stroke="currentColor"');
    expect(html).toContain('stroke-width="1.6"');
    expect(html).toContain('width="18"');
    expect(html).toContain('height="18"');
    expect(html).toContain(iconPath('pencil'));
  });

  it('size 与 className 可覆盖，且默认对读屏隐藏', () => {
    const html = renderToStaticMarkup(<Icon name="trash" size={14} className="spin" />);

    expect(html).toContain('width="14"');
    expect(html).toContain('height="14"');
    // 固定带稿子的 `ic`（稿子 .ic 决定尺寸/描边），调用方的类追加在后面。
    expect(html).toContain('class="ic spin"');
    expect(html).toContain('aria-hidden="true"');
  });

  it('不传 className 时仍然带 ic —— 稿子每个图标都有这个类', () => {
    expect(renderToStaticMarkup(<Icon name="trash" />)).toContain('class="ic"');
  });

  it('分页四枚齐全（五批列表页都要用）', () => {
    for (const name of ['pg-first', 'pg-prev', 'pg-next', 'pg-last'] as const) {
      expect(ICON_NAMES).toContain(name);
    }
  });
});
