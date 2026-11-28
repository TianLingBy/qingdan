import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { DetailTrack } from './OrderDetailUI';

/**
 * 详情「状态轨道」（稿子 `.track` / `.stp`，`design/v3.0/index.html:297–303`）。
 *
 * 这块最容易写错的是**支路终态**：「已取消 / 已驳回」不是主流程的第 4 站，
 * 画成「走到已取消」会让人以为它是正常终点。用例把这条钉死：
 * `current` 传 `null` 时整条轨道不许出现 `cur` 或 `done`。
 */

/** 把渲染出来的轨道解析成「站点 → 状态」序列，比直接断言 HTML 好读。 */
function steps(html: string): Array<[label: string, state: string]> {
  const re = /<div role="listitem" class="stp(?: (done|cur))?"[^>]*>([^<]*)<\/div>/g;
  return [...html.matchAll(re)].map((m) => [m[2] ?? '', m[1] ?? '']);
}

const STEPS = ['进行中', '在途', '已完成'] as const;

describe('DetailTrack 状态轨道', () => {
  it('第一站：只有它自己是 cur，后面都没到', () => {
    const html = renderToStaticMarkup(<DetailTrack steps={STEPS} current="进行中" />);

    expect(steps(html)).toEqual([
      ['进行中', 'cur'],
      ['在途', ''],
      ['已完成', ''],
    ]);
  });

  it('中间站：前站标 done、本站标 cur、后站留白', () => {
    const html = renderToStaticMarkup(<DetailTrack steps={STEPS} current="在途" />);

    expect(steps(html)).toEqual([
      ['进行中', 'done'],
      ['在途', 'cur'],
      ['已完成', ''],
    ]);
  });

  it('末站：前两站都是 done', () => {
    const html = renderToStaticMarkup(<DetailTrack steps={STEPS} current="已完成" />);

    expect(steps(html)).toEqual([
      ['进行中', 'done'],
      ['在途', 'done'],
      ['已完成', 'cur'],
    ]);
  });

  it('`current` 为 null（已取消 / 已驳回）：整条灰掉，不假装走到某一站', () => {
    const html = renderToStaticMarkup(<DetailTrack steps={STEPS} current={null} />);

    expect(steps(html)).toEqual([
      ['进行中', ''],
      ['在途', ''],
      ['已完成', ''],
    ]);
    expect(html).not.toContain('stp cur');
    expect(html).not.toContain('stp done');
    expect(html).not.toContain('aria-current');
  });

  it('不在 steps 里的状态（脏数据）：同样整条灰掉，不越界乱标', () => {
    const html = renderToStaticMarkup(<DetailTrack steps={STEPS} current="已发货" />);

    expect(html).not.toContain('stp cur');
  });

  it('`aria-current` 只挂在当前站，读屏能听出「现在在这」', () => {
    const html = renderToStaticMarkup(<DetailTrack steps={STEPS} current="在途" />);

    expect(html.match(/aria-current="step"/g)).toHaveLength(1);
    expect(html).toContain('aria-label="单据流程"');
    expect(html.match(/role="listitem"/g)).toHaveLength(3);
  });

  it('两站流程（结算单）也画得出来', () => {
    const html = renderToStaticMarkup(<DetailTrack steps={['待确认', '已结算']} current="待确认" />);

    expect(steps(html)).toEqual([
      ['待确认', 'cur'],
      ['已结算', ''],
    ]);
  });
});
