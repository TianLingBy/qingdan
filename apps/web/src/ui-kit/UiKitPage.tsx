import { useState } from 'react';
import {
  Avatar, Button, Chip, ChipGroup, IconButton, Kbd, Mono, Num, PageHeader,
  Pager, Search, Seg, Status, Table, TableFooter, Tag, Card, CardHeader, Grid,
  Input, Select, Field, FormGrid, Alert, StateBlock, EmptyState, ErrorState, LoadingState,
  KpiCard, KpiRow, Bars, Chain, TodoRow, Feed, ChartLegend, Brand, CompanySwitch, UserCard,
  Breadcrumb, SearchTrigger, DataStateChip, ThemeSwitch, SidebarItem, SidebarGroup, Toast, Toasts,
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

      {show('Chart · KPI 四卡', (
        <KpiRow>
          <KpiCard label="本月毛利" tag="C 单" value="¥42,600" hint="已结算 C 单毛利合计" />
          <KpiCard label="在途待签收" tag="D94" value="3" unit="笔" hint="销售单 status = 已发货" />
          <KpiCard label="批次可用量" tag="D38" value="1,028" unit="件" hint="前 200 个批次合计" />
          <KpiCard label="已结算单数" tag="C 单" value="5" unit="单" hint="参与毛利汇总" />
        </KpiRow>
      ), '.kpis > .card.kpi > .kpi-l/.kpi-v/.kpi-m')}

      {show('Chart · 柱状图 / 链路 / 待办 / 动态 / 图例', (
        <>
          <div className="card">
            <CardHeader title="近 6 个月毛利趋势" hint=".bars" />
            <Bars data={[{ label: '7 月', value: '12000' }, { label: '8 月', value: '18000' }, { label: '9 月', value: '-4000' }, { label: '10 月', value: '26000' }, { label: '11 月', value: '42000' }, { label: '12 月', value: '42600' }]} maxAbs={42600} />
          </div>
          <div className="card" style={{ marginTop: 16 }}>
            <CardHeader title="主业务链路" hint=".chain" />
            <Chain nodes={[{ letter: 'A', label: '采购单', note: '原料入库 · 锁批次价', count: 6 }, { letter: 'B', label: '加工单', note: '委外加工 · 记损耗', count: null }, { letter: 'E', label: '销售单', note: '批次出库 · 两步签收', count: 11 }, { letter: 'C', label: '结算单', note: '一单一成本 · 自动生成', count: null }]} />
          </div>
          <div style={{ marginTop: 16 }}>
            <TodoRow title="E-2611-081" hint="喜茶供应链 · 已发货待签收" action="去发货" />
            <Feed items={[{ time: '07:20', title: '销售单 · 审核', detail: 'E-2611-081 · 成功' }, { time: '06:55', title: '平台 · 登录', detail: '成功' }]} />
            <ChartLegend items={[{ label: '已引用', colorVar: 'var(--ink-3)' }, { label: '在途', colorVar: 'var(--transit)' }, { label: '占用', colorVar: 'var(--warn)' }, { label: '可用', colorVar: 'var(--ok)' }]} />
          </div>
        </>
      ), '.bars/.bar / .chain/.lt/.cnt / .todo / .feed / .legend')}

      {show('Nav · 外壳零件', (
        <div style={{ display: 'grid', gap: 12 }}>
          <Brand />
          <CompanySwitch name="星辰商贸总公司" />
          <UserCard initial="王" name="王倩 · 经理" desc="全权 + 看价" />
          <Breadcrumb parts={['单据与结算', '采购单 A']} />
          <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
            <SearchTrigger placeholder="搜索页面、单号、命令…" />
            <DataStateChip />
            <ThemeSwitch dark={false} title="切到暗色" onToggle={() => {}} />
          </div>
          <SidebarItem icon="workbench" label="工作台" count="17" active />
          <SidebarGroup icon="inbox" label="单据与结算" count={6} open onToggle={() => {}}>
            <SidebarItem icon="purchase-orders" label="采购单 A" />
            <SidebarItem icon="sales-orders" label="销售单 E" count="6" />
          </SidebarGroup>
        </div>
      ), '.brand / .co / .me / .crumb / .search / .view-btn / .nav-item / .grp')}

      {show('Decor · Toast', (
        <Toasts items={[{ id: '1', message: '已保存' }, { id: '2', message: '保存失败，请重试', kind: 'bad' }]} />
      ), '.toast / .toasts')}
    </div>
  );
}
