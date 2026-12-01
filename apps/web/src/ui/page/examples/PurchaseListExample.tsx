import { useMemo, useState } from 'react';
import { ListPage, Status, type Column, type ListChipSpec } from '../../index';

/**
 * 采购单 A 列表 · 参考实现（#511 样板）
 *
 * 这个文件是「页面 = 组件拼装」的**可执行样例**：整页只有 3 块 props（页头 / 工具栏 / 表格），
 * 没有 `<div className="card">`、没有 `<table>`、没有 Tailwind、没有任何原语类名。
 *
 * 为什么放在 ui/page/examples/ 而不是替换 apps/web/src/pages/purchase/PurchaseOrdersPage.tsx：
 * 那个文件正在 #516 / #431 手里改（1914 行，含开单表单、发货、撤销、到货、版本冲突）。
 * 本样例先把「列表骨架该怎么拼」定死，等 #516 合并后由 #431 负责人照这份把列表段替换掉，
 * 避免两个人同时改同一文件。
 *
 * 表头 / 状态片 / 空态文案逐字来自 docs/ui/page-recipes.md（anchors.json 真源）。
 */

/** 演示行（真实实现里换成后端 PurchaseOrder 列表 + products 目录）。 */
interface DemoRow {
  readonly id: string;
  readonly no: string;
  readonly supplier: string;
  readonly product: string;
  readonly qty: string;
  readonly amount: string | null;
  readonly status: { readonly label: string; readonly kind: 'now' | 'transit' | 'ok' | 'idle' };
  readonly handler: string;
  readonly date: string;
}

const DEMO_ROWS: readonly DemoRow[] = [
  { id: '1', no: 'A-2611-014', supplier: '云南臻选庄园', product: '阿拉比卡生豆', qty: '500 kg', amount: '¥42,000', status: { label: '进行中', kind: 'now' }, handler: '王倩', date: '2026-11-22' },
  { id: '2', no: 'A-2611-013', supplier: '北欧植基原料', product: '燕麦浓缩浆', qty: '300 桶', amount: '¥26,400', status: { label: '在途', kind: 'transit' }, handler: '陈浩', date: '2026-11-21' },
  { id: '3', no: 'A-2611-012', supplier: '新疆核桃合作社', product: '特级纸皮核桃', qty: '800 kg', amount: '¥19,800', status: { label: '已完成', kind: 'ok' }, handler: '王倩', date: '2026-11-19' },
  { id: '4', no: 'A-2611-011', supplier: '普洱产区联社', product: '阿拉比卡生豆', qty: '200 kg', amount: '¥16,800', status: { label: '已取消', kind: 'idle' }, handler: '陈浩', date: '2026-11-18' },
];

/** 稿子采购单页的状态片顺序与文案（逐字）。 */
const CHIPS: readonly ListChipSpec[] = [
  { key: 'all', label: '全部', count: 4 },
  { key: '进行中', label: '进行中', count: 1 },
  { key: '在途', label: '在途', count: 1 },
  { key: '已完成', label: '已完成', count: 1 },
  { key: '已取消', label: '已取消', count: 1 },
];

export function PurchaseListExample() {
  const [chip, setChip] = useState('all');
  const [scope, setScope] = useState('all');
  const [keyword, setKeyword] = useState('');
  const [page, setPage] = useState(1);
  /** 演示：无看价权限时金额列显示 —（真实实现由 me.scope 决定）。 */
  const [canViewPrice] = useState(true);

  const rows = useMemo(() => {
    const byChip = chip === 'all' ? DEMO_ROWS : DEMO_ROWS.filter((row) => row.status.label === chip);
    const byKeyword = keyword.trim()
      ? byChip.filter((row) => `${row.no}${row.supplier}${row.product}`.includes(keyword.trim()))
      : byChip;
    return byScope(byKeyword, scope);
  }, [chip, keyword, scope]);

  const columns: readonly Column<DemoRow>[] = [
    { key: 'no', title: '单号', mono: true, render: (row) => row.no },
    { key: 'supplier', title: '供应商', render: (row) => row.supplier },
    { key: 'product', title: '物料', render: (row) => row.product },
    { key: 'qty', title: '数量', render: (row) => row.qty },
    { key: 'amount', title: '金额', align: 'right', mono: true, render: (row) => row.amount ?? '—' },
    { key: 'status', title: '状态', render: (row) => <Status kind={row.status.kind}>{row.status.label}</Status> },
    { key: 'handler', title: '负责人', render: (row) => row.handler },
    { key: 'date', title: '日期', mono: true, render: (row) => row.date },
  ];

  return (
    <ListPage<DemoRow>
      title="采购单 A"
      subtitle="向供应商采购，货到入库建批次并锁定批次价（D5）。"
      actions={[
        { label: '导出 CSV', icon: 'dl', need: 'purchase.export' },
        { label: '新建采购单', variant: 'pri', icon: 'plus', need: 'purchase.create' },
      ]}
      search={{ placeholder: '搜索单号、供应商、物料…', value: keyword, onChange: setKeyword }}
      chips={CHIPS}
      chipValue={chip}
      onChipChange={setChip}
      seg={{
        options: [
          { value: 'all', label: '全部单据' },
          { value: 'mine', label: '只看我的' },
        ],
        value: scope,
        onChange: setScope,
      }}
      columns={columns}
      rows={rows}
      rowKey={(row) => row.id}
      state={rows.length === 0 ? 'empty' : 'filled'}
      footerLeft={
        <>
          共 {rows.length} 条 · 合计 <b>{canViewPrice ? '¥105,000' : '—'}</b>
        </>
      }
      pager={{ page, pageCount: Math.max(1, Math.ceil(rows.length / 20)), onChange: setPage }}
    />
  );
}

function byScope(rows: readonly DemoRow[], scope: string): readonly DemoRow[] {
  if (scope !== 'mine') return rows;
  return rows.filter((row) => row.handler === '王倩');
}
