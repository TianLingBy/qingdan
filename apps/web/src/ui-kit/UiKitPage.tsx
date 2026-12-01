import { useState } from 'react';
import {
  Avatar, Button, Chip, ChipGroup, IconButton, Kbd, Mono, Num, PageHeader,
  Pager, Search, Seg, Status, Table, TableFooter, Tag, Card, CardHeader, Grid,
  Input, Select, Field, FormGrid, Alert, StateBlock, EmptyState, ErrorState, LoadingState,
} from '../ui';

/**
 * /ui-kit（#510 PR-1）：组件验收现场，隐藏路由，不进侧栏/entries。
 * 每个组件按「稿子类名 → 实现」两列展示全部变体，可切亮/暗（用顶栏主题按钮）。
 * 放 src/ui-kit/ 而非 pages/：避开 component-only 关对 pages/ 的扫描（本页演示用少量行内布局样式）。
 */
export function UiKitPage() {
  const [seg, setSeg] = useState('all');
  const [q, setQ] = useState('');
  const [page, setPage] = useState(1);
  const [chip, setChip] = useState('all');

  const show = (name: string, node: React.ReactNode, draft: string) => (
    <section className="card" style={{ marginBottom: 16 }}>
      <CardHeader title={name} hint={<code>{draft}</code>} />
      <div style={{ padding: 20 }}>{node}</div>
    </section>
  );

  return (
    <div className="wrap">
      <PageHeader
        title="UI Kit · v3.0"
        subtitle="组件验收现场：标题右侧 code 是稿子类名，下方是实现。本页隐藏，不进侧栏与 entries。"
      />

      {show('Button · 按钮变体', (
        <div className="acts">
          <Button>导出 CSV</Button>
          <Button variant="pri" icon="plus">新建采购单</Button>
          <Button variant="sm" icon="dl">利润报表</Button>
          <Button disabled title="需要 purchase.export 权限">导出 CSV（禁用）</Button>
          <IconButton name="refresh" label="刷新" />
        </div>
      ), '.btn / .btn.pri / .btn.sm / .ib')}

      {show('Chip / ChipGroup · 状态片', (
        <ChipGroup>
          <Chip on={chip === 'all'} count={10} onClick={() => setChip('all')}>全部</Chip>
          <Chip on={chip === 'now'} count={3} onClick={() => setChip('now')}>进行中</Chip>
          <Chip on={chip === 'transit'} count={3} onClick={() => setChip('transit')}>在途</Chip>
          <Chip on={chip === 'cancel'} count={1} onClick={() => setChip('cancel')}>已取消</Chip>
        </ChipGroup>
      ), '.chips > .chip / .chip.on')}

      {show('Status · 状态徽标', (
        <div className="chips">
          <Status kind="now">进行中</Status>
          <Status kind="transit">在途</Status>
          <Status kind="ok">已完成</Status>
          <Status kind="warn">待处理</Status>
          <Status kind="bad">待确认</Status>
          <Status>已取消</Status>
        </div>
      ), '.st / .st.now / .st.transit / .st.ok / .st.warn / .st.bad')}

      {show('Seg / Search / Tag', (
        <div className="acts">
          <Seg options={[{ value: 'all', label: '全部单据' }, { value: 'mine', label: '只看我的' }]} value={seg} onChange={setSeg} />
          <Search placeholder="搜索单号、供应商、物料…" value={q} onChange={setQ} kbd="Ctrl K" />
          <Tag icon="star">王倩</Tag>
          <Kbd>Ctrl K</Kbd>
        </div>
      ), '.seg / .search / .tag / .kbd')}

      {show('Table / Pager / TableFooter', (
        <>
          <Table
            columns={[
              { key: 'no', title: '单号', mono: true, render: (r: { no: string }) => r.no },
              { key: 'name', title: '供应商', render: (r: { name: string }) => r.name },
              { key: 'status', title: '状态', render: (r: { st: string }) => <Status kind="now">{r.st}</Status> },
            ]}
            rows={[{ no: 'A-2611-014', name: '云南臻选庄园', st: '进行中' }]}
            rowKey={(r) => r.no}
            onRowClick={() => undefined}
          />
          <TableFooter left={<><Num>1</Num> 条 · 合计 <Mono>¥42,600</Mono></>} right={<Pager page={page} pageCount={3} onChange={setPage} />} />
        </>
      ), '.tw > table > thead/tbody > .r-row / .tf / .pager')}

      {show('Grid / Card / Avatar', (
        <Grid>
          <Card>
            <CardHeader title="卡片 A" hint="g2 左栏" />
            <div style={{ padding: 20 }}><Avatar label="王" /> 王倩 · 经理</div>
          </Card>
          <Card>
            <CardHeader title="卡片 B" hint="g2 右栏" />
            <div style={{ padding: 20 }}>两栏栅格演示</div>
          </Card>
        </Grid>
      ), '.g2 > .card > .card-h / .ava')}

      {show('Form · 表单零件', (
        <FormGrid>
          <Field label="单号" required><Input value="A-2611-014" onChange={() => {}} /></Field>
          <Field label="状态"><Select value="now" onChange={() => {}} options={[{ value: 'now', label: '进行中' }, { value: 'ok', label: '已完成' }]} /></Field>
        </FormGrid>
      ), '.fm > .field > .ipt / .sel')}

      {show('Alert · 提示', (
        <Alert>手机号格式不正确，请重新输入。</Alert>
      ), '.lg-alert')}

      {show('State · 四态（当前 empty）', (
        <StateBlock
          state="empty"
          filled={<div>正常数据</div>}
          empty={<EmptyState title="还没有采购单" desc="向供应商下单后会出现在这里。" />}
          error={<ErrorState onRetry={() => {}} />}
          loading={<LoadingState />}
        />
      ), '.st-block(.filled/.empty/.loading/.error) / .state / .sk')}
    </div>
  );
}
