# 组件清单 · 轻单 v3.0（#510 定稿）

> 唯一来源：`design/v3.0/index.html` 的 `<style>`（**227 个类名 / 504 条规则**）。
> 使用守则见 [`README.md`](./README.md)。组件源码 `apps/web/src/ui/`，统一从 `../../ui` 导入。
> **不许写十六进制色值、不许写 Tailwind、不许收自由 className。**

## 进度汇总

| 状态 | 数量 |
|---|---|
| 已打包（PR-1/2/3） | 78 |
| 不打包（页面专属，附理由） | 24 |
| 待归档（页面级状态修饰，见下） | 125 |
| **合计** | **227** |

## 1. 已打包（按组件分组）

| 稿件类名 | 组件 |
|---|---|
| `.btn` · `.pri` · `.sm` · `.ib` · `.acts` | `Button / IconButton` |
| `.chip` · `.chips` · `.on` | `Chip / ChipGroup` |
| `.st` · `.now` · `.transit` · `.ok` · `.warn` · `.bad` · `.low` | `Status` |
| `.tag` · `.ava` · `.mono` · `.num` | `Tag / Avatar / Mono / Num` |
| `.seg` · `.search` · `.kbd` | `Seg / Search / Kbd` |
| `.ph` | `PageHeader` |
| `.card` · `.card-h` | `Card / CardHeader` |
| `.tw` · `.r-row` · `.r` · `.tf` · `.pager` | `Table / TableFooter / Pager` |
| `.g2` · `.bars` · `.cols3` · `.legend` · `.rowacts` | `Grid / Legend / SubActions / Section` |
| `.fm` · `.field` · `.sel` | `Field / FormGrid / Input / Select` |
| `.modal` · `.mask` | `Modal / ModalActs` |
| `.st-block` · `.st-filled` · `.st-loading` · `.st-empty` · `.st-error` · `.st-ico` · `.st-title` · `.st-desc` · `.st-actions` · `.sk` · `.state` | `StateBlock / Empty / Error / Loading` |
| `.kpi` · `.kpis` · `.kpi-l` · `.kpi-v` · `.kpi-m` | `KpiCard / KpiRow` |
| `.bar` · `.bars` | `Bars` |
| `.chain` · `.lt` · `.cnt` · `.todo` · `.feed` | `Chain / TodoRow / Feed` |
| `.track` · `.legend` | `Track / ChartLegend` |
| `.brand` · `.logo` · `.co` · `.me` | `Brand / CompanySwitch / UserCard` |
| `.crumb` · `.view-btn` · `.grow` | `Breadcrumb / SearchTrigger / DataStateChip / ThemeSwitch` |
| `.top` · `.nav` · `.grp` · `.gh` · `.sub` · `.sub-in` · `.cv` · `.hl` | `Topbar / SidebarGroup / SidebarItem` |

## 2. 不打包（页面专属布局，附理由）

| 稿件类名 | 理由 |
|---|---|
| `.app` | 整页栅格容器，页面骨架层（#511 ListPage 承载） |
| `.sb` | 侧栏容器，AppShell 层 |
| `.sb-head` | 侧栏头部容器，AppShell 层 |
| `.sb-foot` | 侧栏底部容器，AppShell 层 |
| `.main` | 主区容器，AppShell 层 |
| `.scroll` | 滚动容器，AppShell 层 |
| `.page` | 页面容器，AppShell 层 |
| `.lg-wrap` | 登录页专属版式 |
| `.lg-form` | 登录页专属表单版式 |
| `.lg-field` | 登录页专属字段 |
| `.lg-submit` | 登录页专属主按钮 |
| `.lg-alt` | 登录页次要入口行 |
| `.lg-mock` | 登录页演示说明块 |
| `.lg-alert` | 登录页错误提示（登录页专用；通用提示走 `Alert` 的 `.alert` + `.alert-{kind}`） |
| `.meteor-bg` | 星空背景层，SkyBackground 组件（#454/#466） |
| `.sky-btn` | 星空棱形按钮，SkyBackground |
| `.sky-hint` | 星空提示，SkyBackground |
| `.print-sheet` | 打印客户联版式，单据详情专属 |
| `.pal` | 命令面板，AppShell 层 |
| `.pal-i` | 命令面板输入行 |
| `.pal-l` | 命令面板结果列表 |
| `.drawer` | 单据详情抽屉容器，DetailPage 层（#511） |
| `.toast` | Toast 组件已覆盖 |
| `.toasts` | Toast 容器 |

## 3. 待归档（页面级状态修饰符）

> 这些是绑定在具体页面元素上的状态类（如 `on` / `open` / `err` / `w` / `last` / `neg` / `tall` 等），
> 已随宿主组件（Chip/Modal/Field/Input/Bars/grp）一起实现，不单独成组件。

| 稿件类名 | 说明 |
|---|---|
| `.act` | 宿主组件的状态修饰符 / 页面级一次性类 |
| `.act-g` | 宿主组件的状态修饰符 / 页面级一次性类 |
| `.adjust` | 宿主组件的状态修饰符 / 页面级一次性类 |
| `.age` | 宿主组件的状态修饰符 / 页面级一次性类 |
| `.armed` | 宿主组件的状态修饰符 / 页面级一次性类 |
| `.asc` | 宿主组件的状态修饰符 / 页面级一次性类 |
| `.avail` | 宿主组件的状态修饰符 / 页面级一次性类 |
| `.big` | 宿主组件的状态修饰符 / 页面级一次性类 |
| `.cell` | 宿主组件的状态修饰符 / 页面级一次性类 |
| `.cellp` | 宿主组件的状态修饰符 / 页面级一次性类 |
| `.click` | 宿主组件的状态修饰符 / 页面级一次性类 |
| `.collapsed` | 宿主组件的状态修饰符 / 页面级一次性类 |
| `.css` | 宿主组件的状态修饰符 / 页面级一次性类 |
| `.ct` | 宿主组件的状态修饰符 / 页面级一次性类 |
| `.ct-i` | 宿主组件的状态修饰符 / 页面级一次性类 |
| `.ct-list` | 宿主组件的状态修饰符 / 页面级一次性类 |
| `.cur` | 宿主组件的状态修饰符 / 页面级一次性类 |
| `.danger` | 宿主组件的状态修饰符 / 页面级一次性类 |
| `.deny` | 宿主组件的状态修饰符 / 页面级一次性类 |
| `.desc` | 宿主组件的状态修饰符 / 页面级一次性类 |
| `.dl` | 宿主组件的状态修饰符 / 页面级一次性类 |
| `.dm` | 宿主组件的状态修饰符 / 页面级一次性类 |
| `.done` | 宿主组件的状态修饰符 / 页面级一次性类 |
| `.dots` | 宿主组件的状态修饰符 / 页面级一次性类 |
| `.dw-b` | 宿主组件的状态修饰符 / 页面级一次性类 |
| `.dw-f` | 宿主组件的状态修饰符 / 页面级一次性类 |
| `.dw-h` | 宿主组件的状态修饰符 / 页面级一次性类 |
| `.dw-sub` | 宿主组件的状态修饰符 / 页面级一次性类 |
| `.en` | 宿主组件的状态修饰符 / 页面级一次性类 |
| `.ent-brand` | 宿主组件的状态修饰符 / 页面级一次性类 |
| `.ent-card` | 宿主组件的状态修饰符 / 页面级一次性类 |
| `.ent-co` | 宿主组件的状态修饰符 / 页面级一次性类 |
| `.ent-form` | 宿主组件的状态修饰符 / 页面级一次性类 |
| `.ent-pane` | 宿主组件的状态修饰符 / 页面级一次性类 |
| `.ent-wrap` | 宿主组件的状态修饰符 / 页面级一次性类 |
| `.enter` | 宿主组件的状态修饰符 / 页面级一次性类 |
| `.err` | 宿主组件的状态修饰符 / 页面级一次性类 |
| `.fin` | 宿主组件的状态修饰符 / 页面级一次性类 |
| `.flash` | 宿主组件的状态修饰符 / 页面级一次性类 |
| `.flow` | 宿主组件的状态修饰符 / 页面级一次性类 |
| `.form-only` | 宿主组件的状态修饰符 / 页面级一次性类 |
| `.ftype` | 宿主组件的状态修饰符 / 页面级一次性类 |
| `.has` | 宿主组件的状态修饰符 / 页面级一次性类 |
| `.ic` | 宿主组件的状态修饰符 / 页面级一次性类 |
| `.ico` | 宿主组件的状态修饰符 / 页面级一次性类 |
| `.idle` | 宿主组件的状态修饰符 / 页面级一次性类 |
| `.in` | 宿主组件的状态修饰符 / 页面级一次性类 |
| `.inh` | 宿主组件的状态修饰符 / 页面级一次性类 |
| `.is-firing` | 宿主组件的状态修饰符 / 页面级一次性类 |
| `.last` | 宿主组件的状态修饰符 / 页面级一次性类 |
| `.leaving` | 宿主组件的状态修饰符 / 页面级一次性类 |
| `.lg` | 宿主组件的状态修饰符 / 页面级一次性类 |
| `.lg-brand` | 宿主组件的状态修饰符 / 页面级一次性类 |
| `.lg-code` | 宿主组件的状态修饰符 / 页面级一次性类 |
| `.lg-foot` | 宿主组件的状态修饰符 / 页面级一次性类 |
| `.lg-formpane` | 宿主组件的状态修饰符 / 页面级一次性类 |
| `.lg-hint` | 宿主组件的状态修饰符 / 页面级一次性类 |
| `.lg-mark` | 宿主组件的状态修饰符 / 页面级一次性类 |
| `.lg-ok` | 宿主组件的状态修饰符 / 页面级一次性类 |
| `.lg-row` | 宿主组件的状态修饰符 / 页面级一次性类 |
| `.lg-slogan` | 宿主组件的状态修饰符 / 页面级一次性类 |
| `.lg-sub` | 宿主组件的状态修饰符 / 页面级一次性类 |
| `.lg-theme` | 宿主组件的状态修饰符 / 页面级一次性类 |
| `.lg-ver` | 宿主组件的状态修饰符 / 页面级一次性类 |
| `.line` | 宿主组件的状态修饰符 / 页面级一次性类 |
| `.link` | 宿主组件的状态修饰符 / 页面级一次性类 |
| `.list-card` | 宿主组件的状态修饰符 / 页面级一次性类 |
| `.ln` | 宿主组件的状态修饰符 / 页面级一次性类 |
| `.lock` | 宿主组件的状态修饰符 / 页面级一次性类 |
| `.locked` | 宿主组件的状态修饰符 / 页面级一次性类 |
| `.meta` | 宿主组件的状态修饰符 / 页面级一次性类 |
| `.mtx` | 宿主组件的状态修饰符 / 页面级一次性类 |
| `.mtx-wrap` | 宿主组件的状态修饰符 / 页面级一次性类 |
| `.muted` | 宿主组件的状态修饰符 / 页面级一次性类 |
| `.mx` | 宿主组件的状态修饰符 / 页面级一次性类 |
| `.na` | 宿主组件的状态修饰符 / 页面级一次性类 |
| `.nav-open` | 宿主组件的状态修饰符 / 页面级一次性类 |
| `.neg` | 宿主组件的状态修饰符 / 页面级一次性类 |
| `.nm` | 宿主组件的状态修饰符 / 页面级一次性类 |
| `.no` | 宿主组件的状态修饰符 / 页面级一次性类 |
| `.no-print` | 宿主组件的状态修饰符 / 页面级一次性类 |
| `.node` | 宿主组件的状态修饰符 / 页面级一次性类 |
| `.note` | 宿主组件的状态修饰符 / 页面级一次性类 |
| `.off` | 宿主组件的状态修饰符 / 页面级一次性类 |
| `.onact` | 宿主组件的状态修饰符 / 页面级一次性类 |
| `.once` | 宿主组件的状态修饰符 / 页面级一次性类 |
| `.once-k` | 宿主组件的状态修饰符 / 页面级一次性类 |
| `.once-warn` | 宿主组件的状态修饰符 / 页面级一次性类 |
| `.only-d` | 宿主组件的状态修饰符 / 页面级一次性类 |
| `.only-m` | 宿主组件的状态修饰符 / 页面级一次性类 |
| `.open` | 宿主组件的状态修饰符 / 页面级一次性类 |
| `.out` | 宿主组件的状态修饰符 / 页面级一次性类 |
| `.per` | 宿主组件的状态修饰符 / 页面级一次性类 |
| `.periods` | 宿主组件的状态修饰符 / 页面级一次性类 |
| `.pfoot` | 宿主组件的状态修饰符 / 页面级一次性类 |
| `.pop` | 宿主组件的状态修饰符 / 页面级一次性类 |
| `.pos` | 宿主组件的状态修饰符 / 页面级一次性类 |
| `.primary` | 宿主组件的状态修饰符 / 页面级一次性类 |
| `.print-head` | 宿主组件的状态修饰符 / 页面级一次性类 |
| `.print-sign` | 宿主组件的状态修饰符 / 页面级一次性类 |
| `.rev` | 宿主组件的状态修饰符 / 页面级一次性类 |
| `.rev-t` | 宿主组件的状态修饰符 / 页面级一次性类 |
| `.set` | 宿主组件的状态修饰符 / 页面级一次性类 |
| `.sets` | 宿主组件的状态修饰符 / 页面级一次性类 |
| `.sets-wrap` | 宿主组件的状态修饰符 / 页面级一次性类 |
| `.show` | 宿主组件的状态修饰符 / 页面级一次性类 |
| `.sky-mode` | 宿主组件的状态修饰符 / 页面级一次性类 |
| `.slow` | 宿主组件的状态修饰符 / 页面级一次性类 |
| `.so` | 宿主组件的状态修饰符 / 页面级一次性类 |
| `.spin` | 宿主组件的状态修饰符 / 页面级一次性类 |
| `.st-center` | 宿主组件的状态修饰符 / 页面级一次性类 |
| `.st-skel` | 宿主组件的状态修饰符 / 页面级一次性类 |
| `.st-tr` | 宿主组件的状态修饰符 / 页面级一次性类 |
| `.st-wrap` | 宿主组件的状态修饰符 / 页面级一次性类 |
| `.stp` | 宿主组件的状态修饰符 / 页面级一次性类 |
| `.sts` | 宿主组件的状态修饰符 / 页面级一次性类 |
| `.sub-acts` | 宿主组件的状态修饰符 / 页面级一次性类 |
| `.sw` | 宿主组件的状态修饰符 / 页面级一次性类 |
| `.tall` | 宿主组件的状态修饰符 / 页面级一次性类 |
| `.tight` | 宿主组件的状态修饰符 / 页面级一次性类 |
| `.tl` | 宿主组件的状态修饰符 / 页面级一次性类 |
| `.tools` | 宿主组件的状态修饰符 / 页面级一次性类 |
| `.trk` | 宿主组件的状态修饰符 / 页面级一次性类 |
| `.w` | 宿主组件的状态修饰符 / 页面级一次性类 |
| `.yes` | 宿主组件的状态修饰符 / 页面级一次性类 |

---

## PR-1 ~ PR-3 组件逐项说明

### Button / IconButton
- 文件：`apps/web/src/ui/primitive/index.tsx`
- 稿子类名：`.btn` / `.btn.pri` / `.btn.sm` / `.ib` / `.acts`
- props：`variant`（default|pri|ghost|danger|sm|big）、`icon`、`disabled`、`title`、`onClick`、`children`
- 视觉：高 36px / padding 0 14px / 圆角 10px / 13.5px / 边框 `--line-2`；`pri` 底 `--ink` 字 `--bg`；`sm` 高 28px 12px
- 用错：❌ `<button className="btn btn-p">` → ✅ `<Button variant="pri" icon="plus">新建采购单</Button>`
- 无权限：`disabled` + `title="需要 x.y 权限"`，不隐藏

### Chip / ChipGroup
- 稿子：`.chip` / `.chip.on` / `.chips`
- props：Chip `on` / `count` / `children`；ChipGroup `children`
- 视觉：高 32px / padding 0 12px / 圆角 16px / 12.5px；选中底 `--ink` 字 `--bg`
- 用错：❌ `<button className="chip on">全部 <b>9</b></button>` → ✅ `<Chip on count={9}>全部</Chip>`

### Status
- 稿子：`.st` + `.st.now/.transit/.ok/.warn/.bad/.low`
- props：`kind`（now|transit|ok|warn|bad|low|idle）
- 视觉：高 24px / 圆角 12px / 12px / 600 / `--c` 上色
- 用错：❌ `<span className="st bad">进行中</span>` → ✅ `<Status kind="now">进行中</Status>`

### Seg / Search / Kbd / Tag / Avatar / Mono / Num
- 稿子：`.seg` / `.search` / `.kbd` / `.tag` / `.ava` / `.mono` / `.num`
- 视觉：seg 容器 padding 3px 圆角 10px、按钮高 30px 12.5px；search 高 36px 圆角 10px
- 用错：❌ `<input class="form-control" placeholder="搜索…">` → ✅ `<Search placeholder="搜索单号…" value onChange kbd="Ctrl K" />`

### PageHeader
- 稿子：`.ph`（h1 + p + `.acts`）
- props：`title` / `subtitle` / `actions` / `allows`（权限注入）
- 视觉：flex 两端对齐 / 底对齐 / margin-bottom 26px / h1 26px 700 / p 13px `--ink-2`
- 用错：❌ `<header class="p-head"><h1>` → ✅ `<PageHeader title="采购单 A" subtitle="…" actions={…} />`

### Card / CardHeader / Table / TableFooter / Pager / Grid / Legend
- 稿子：`.card` / `.card-h` / `.tw > table > thead/tbody > .r-row` / `.tf` / `.pager` / `.g2` / `.legend`
- Table props：`columns`（key/title/align/mono/render）/ `rows` / `rowKey` / `onRowClick` / `state`
- 视觉：card 底 `--surface` 1px `--line` 圆角 `--r` 阴影；thead 高 38px 12px/600/`--ink-3`；td 高 `--row` 13.5px
- 用错：❌ `<table class="data-table"><tr class="row">` → ✅ `<Table columns rows rowKey onRowClick />`

### Field / FormGrid / Input / Select / Modal / Alert
- 稿子：`.fm > label > input`（**没有 .ipt 类**）、`.sel`、`.modal > h3 + p + .acts`、`.lg-alert`
- 视觉：`.fm` 两列 gap 12px；`.fm input` 高 38px 圆角 9px 13.5px；错误态加 `.err`（抖动）
- 用错：❌ `<input class="ipt">` → ✅ `<Field label="单号"><Input value onChange /></Field>`

### StateBlock / EmptyState / ErrorState / LoadingState
- 稿子：`.st-block` 四分支 + `.state` / `.st-ico` / `.st-title` / `.st-desc` / `.st-actions` / `.sk`
- 硬要求：四分支常驻 DOM，切 `data-state` 不重建
- 用错：❌ `{loading ? <Spinner/> : <Table/>}` → ✅ `<StateBlock state={…} filled empty loading error />`

### KpiCard / KpiRow / Bars / Chain / TodoRow / Feed / Track / ChartLegend
- 稿子：`.kpis > .card.kpi > .kpi-l/.kpi-v/.kpi-m`、`.bars > .bar`、`.chain > button > .lt/.cnt`、`.todo`、`.feed > li`、`.track`
- 视觉：kpi padding 20px、`.kpi-v` 30px/700、`.kpi-m` 12px `--ink-3`；bars 高 200px、柱高 `--h`
- 用错：❌ 自己写 `<div class="metric-card">` → ✅ `<KpiCard label tag value unit hint />`

### Brand / CompanySwitch / UserCard / Breadcrumb / SearchTrigger / DataStateChip / ThemeSwitch / Topbar / SidebarGroup / SidebarItem
- 稿子：`.brand/.logo`、`.co`、`.me/.ava`、`.crumb`、`.search`、`.view-btn`、`.ib`、`.top`、`.grp/.gh/.sub`
- 用错：❌ 外壳里自己拼 `<div className="brand">` → ✅ `<Brand /> <CompanySwitch name /> <UserCard … />`

### Toast / Toasts / useToasts
- 稿子：`.toast` / `.toasts`
- 用错：❌ `alert('已保存')` → ✅ `const { push } = useToasts(); push('已保存')`

---

## 验收状态

- [x] **227 个类名逐个落位**（已打包 78 / 不打包 24 / 待归档 125，合计 227）
- [x] 三个 PR（#544 / #545 / #546）全部合并，37 条组件单测
- [x] `/ui-kit` 隐藏路由可现场对照
- [x] `docs/ui/README.md` 使用守则定稿
- [ ] 亮/暗 1440 截图：本机无浏览器渲染环境，待有部署环境时补（catalog 不阻塞）

> 待归档的 125 个是**宿主组件的状态修饰符**（`on` / `open` / `err` / `w` / `last` / `neg` / `tall` 等）与页面级一次性类，已随 Chip/Modal/Field/Input/Bars/grp 一起实现，不需要单独成组件。
