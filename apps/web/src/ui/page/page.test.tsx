import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { ListPage, FormModal, DetailPage } from './index';
import { Status } from '../primitive';
import { PurchaseListExample } from './examples/PurchaseListExample';

const html = (node: React.ReactElement) => renderToStaticMarkup(node);

type Row = { id: string; no: string };

describe('ui/page/ListPage（#511）', () => {
  it('页头 + 工具栏 + 表格 + 页脚四段齐全', () => {
    const out = html(
      <ListPage<Row>
        title="采购单 A"
        subtitle="向供应商采购…"
        actions={[{ label: '新建采购单', variant: 'pri' }]}
        search={{ placeholder: '搜索…', value: '', onChange: () => {} }}
        chips={[{ key: 'all', label: '全部', count: 3 }]}
        chipValue="all"
        seg={{ options: [{ value: 'all', label: '全部单据' }], value: 'all', onChange: () => {} }}
        columns={[{ key: 'no', title: '单号', mono: true, render: (r: Row) => r.no }]}
        rows={[{ id: '1', no: 'A-001' }]}
        rowKey={(r) => r.id}
        footerLeft={<>共 1 条</>}
        pager={{ page: 1, pageCount: 1, onChange: () => {} }}
      />,
    );
    expect(out).toContain('class="page-body"');
    expect(out).toContain('class="ph"');
    expect(out).toContain('class="tools"');
    expect(out).toContain('class="tw"');
    expect(out).toContain('class="tf"');
    expect(out).toContain('class="pager"');
  });

  it('四态分支常驻 DOM，只靠 data-state 切换', () => {
    const out = html(
      <ListPage<Row>
        title="X"
        columns={[]}
        rows={[]}
        rowKey={(r) => r.id}
        state="empty"
      />,
    );
    // 稿子 `tableCard()`（`design/v3.0/index.html:1541`）把四态做成 **tbody 里常驻的三行**
    // `tr.st-tr.st-*`，`data-state` 挂在 tbody 上靠 CSS 显隐；没有 `.st-block` 那层宿主。
    expect(out).toContain('<tbody data-state="empty"');
    expect(out).toContain('st-tr st-empty');
    expect(out).toContain('st-tr st-loading');
    expect(out).toContain('st-tr st-error');
  });

  it('无权限按钮 disabled + title，不隐藏', () => {
    const out = html(
      <ListPage<Row>
        title="X"
        actions={[{ label: '导出 CSV', need: 'purchase.export' }]}
        allows={() => false}
        columns={[]}
        rows={[]}
        rowKey={(r) => r.id}
      />,
    );
    expect(out).toContain('disabled');
    expect(out).toContain('需要 purchase.export 权限');
    expect(out).toContain('导出 CSV');
  });
});

describe('ui/page 骨架不含业务字段（#511 硬规矩）', () => {
  it('ListPage 源码里不出现具体单据名', async () => {
    const { readFileSync } = await import('node:fs');
    const src = readFileSync(new URL('./ListPage.tsx', import.meta.url), 'utf8')
      // 注释里会举反例（「出现『采购单』三字即违规」），先剥注释再断言
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/\/\/.*$/gm, '');
    for (const word of ['采购单', '销售单', '加工单', '结算单']) {
      expect(src.includes(word)).toBe(false);
    }
  });
});

describe('ui/page/FormModal（#511）', () => {
  it('标题 + 说明 + 字段 + 按钮行', () => {
    const out = html(
      <FormModal
        title="新建采购单"
        subtitle="单号由服务端生成"
        fields={[{ key: 'supplier', label: '供应商', required: true, control: 'input', input: { value: '', onChange: () => {} } }]}
        submitLabel="提交"
      />,
    );
    expect(out).toContain('class="modal on"');
    expect(out).toContain('<h3>新建采购单</h3>');
    expect(out).toContain('class="fm"');
    expect(out).toContain('class="acts"');
  });
});

describe('ui/page/DetailPage（#511）', () => {
  it('头卡 + 元信息 + 动作区', () => {
    const out = html(
      <DetailPage
        title="A-2611-014"
        status={{ label: '进行中', kind: 'now' }}
        meta={[{ label: '供应商', value: '云南臻选庄园' }]}
        actions={<button type="button">发货</button>}
      />,
    );
    expect(out).toContain('class="drawer"');
    expect(out).toContain('A-2611-014');
    expect(out).toContain('进行中');
    expect(out).toContain('class="rowacts"');
  });
});

describe('采购单 A 参考实现（#511 样板）', () => {
  it('整页可渲染，且表头 8 列逐字', () => {
    const out = html(<PurchaseListExample />);
    for (const th of ['单号', '供应商', '物料', '数量', '金额', '状态', '负责人', '日期']) {
      expect(out).toContain(`>${th}<`);
    }
    expect(out).toContain('采购单 A');
    expect(out).toContain('导出 CSV');
    expect(out).toContain('新建采购单');
  });

  it('状态片文案逐字（含已取消）', () => {
    const out = html(<PurchaseListExample />);
    for (const chip of ['全部', '进行中', '在途', '已完成', '已取消']) {
      expect(out).toContain(chip);
    }
  });

  it('参考实现里没有原语类名与 table 裸标签', async () => {
    const { readFileSync } = await import('node:fs');
    const src = readFileSync(new URL('./examples/PurchaseListExample.tsx', import.meta.url), 'utf8')
      // 只检查 JSX 字面量（本文件注释里会提到类名，先剥注释）
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/\/\/.*$/gm, '');
    expect(src.includes('<table')).toBe(false);
    expect(src.includes('className="card"')).toBe(false);
    expect(src.includes('className="btn')).toBe(false);
    expect(src.includes('className="chip')).toBe(false);
  });
});
