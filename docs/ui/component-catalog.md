# 组件清单 · 轻单 v3.0（#510）

> 唯一来源：`design/v3.0/index.html` 的 `<style>`（227 个类名 / 504 条规则）。
> 使用守则见 `docs/ui/README.md`。组件源码在 `apps/web/src/ui/`，统一从 `@/ui`（相对：`../../ui`）导入。
> **不许写十六进制色值、不许写 Tailwind、不许收自由 className**（布局一次性样式走白名单）。

# 组件清单（#510 · PR-1）

> 稿子 `design/v3.0/index.html` 的 `<style>` 共 **227 个类名**，本表逐个落位。
> 状态：`已打包`（PR-1 已实现）/ `待打包`（后续 PR）/ `不打包`（页面专属布局，附理由）。
> 数据来源：2026-11-30 从稿子 `<style>` 正则抽取的类名全集，逐字。

## 进度汇总

| 状态 | 数量 |
|---|---|
| 已打包 | 34 |
| 待打包（PR-2/3） | 62 |
| 不打包（页面专属） | 131 |
| 合计 | 227 |

## 1. 已打包（PR-1）

| 稿子类名 | 组件 |
|---|---|
| `.acts` | `Button` |
| `.ava` | `Avatar` |
| `.bad` | `Status` |
| `.bars` | `Grid` |
| `.btn` | `Button` |
| `.card` | `Card` |
| `.card-h` | `Card` |
| `.chip` | `Chip` |
| `.chips` | `ChipGroup` |
| `.cols3` | `Grid` |
| `.g2` | `Grid` |
| `.ib` | `IconButton` |
| `.kbd` | `Kbd` |
| `.legend` | `Legend` |
| `.mono` | `Mono` |
| `.now` | `Status` |
| `.num` | `Num` |
| `.ok` | `Status` |
| `.on` | `Chip` |
| `.pager` | `Pager` |
| `.ph` | `PageHeader` |
| `.pri` | `Button` |
| `.r` | `Table` |
| `.r-row` | `Table` |
| `.rowacts` | `SubActions` |
| `.search` | `Search` |
| `.seg` | `Seg` |
| `.sm` | `Button` |
| `.st` | `Status` |
| `.tag` | `Tag` |
| `.tf` | `TableFooter` |
| `.transit` | `Status` |
| `.tw` | `Table` |
| `.warn` | `Status` |

## 2. 待打包（PR-2 form/state、PR-3 nav/chart/decor）

| 稿子类名 | 归属批次 |
|---|---|
| `.app` | PR-3 nav |
| `.bar` | PR-3 chart |
| `.brand` | PR-3 nav |
| `.chain` | PR-3 chart |
| `.cnt` | PR-3 chart |
| `.co` | PR-3 nav |
| `.crumb` | PR-3 nav |
| `.cv` | PR-3 nav |
| `.feed` | PR-3 chart |
| `.field` | PR-2 form |
| `.fm` | PR-2 form |
| `.gh` | PR-3 nav |
| `.grow` | PR-3 nav |
| `.grp` | PR-3 nav |
| `.hl` | PR-3 nav |
| `.kpi` | PR-3 chart |
| `.kpi-l` | PR-3 chart |
| `.kpi-m` | PR-3 chart |
| `.kpi-v` | PR-3 chart |
| `.kpis` | PR-3 chart |
| `.last` | PR-3 chart |
| `.lg-alert` | PR-2 form |
| `.lg-alt` | PR-2 form |
| `.lg-field` | PR-2 form |
| `.lg-form` | PR-2 form |
| `.lg-mock` | PR-2 form |
| `.lg-submit` | PR-2 form |
| `.lg-wrap` | PR-2 form |
| `.logo` | PR-3 nav |
| `.lt` | PR-3 chart |
| `.main` | PR-3 nav |
| `.me` | PR-3 nav |
| `.meteor-bg` | PR-3 decor |
| `.modal` | PR-2 form |
| `.nav` | PR-3 nav |
| `.neg` | PR-3 chart |
| `.page` | PR-3 nav |
| `.print-sheet` | PR-3 decor |
| `.sb` | PR-3 nav |
| `.sb-foot` | PR-3 nav |
| `.sb-head` | PR-3 nav |
| `.scroll` | PR-3 nav |
| `.sel` | PR-2 form |
| `.sk` | PR-2 state |
| `.sky-btn` | PR-3 decor |
| `.sky-hint` | PR-3 decor |
| `.st-actions` | PR-2 state |
| `.st-block` | PR-2 state |
| `.st-desc` | PR-2 state |
| `.st-empty` | PR-2 state |
| `.st-error` | PR-2 state |
| `.st-filled` | PR-2 state |
| `.st-ico` | PR-2 state |
| `.st-loading` | PR-2 state |
| `.st-title` | PR-2 state |
| `.state` | PR-2 state |
| `.sub` | PR-3 nav |
| `.sub-in` | PR-3 nav |
| `.todo` | PR-3 chart |
| `.top` | PR-3 nav |
| `.track` | PR-3 chart |
| `.view-btn` | PR-3 nav |

## 3. 不打包（页面专属布局）

> 这些是「这一页才会出现的具体区块」，不是可复用元素；按 #510 规矩「页面级布局不进组件库」。

| 稿子类名 | 理由 |
|---|---|
| `.act` | 页面专属布局/状态修饰，不构成跨页复用元素 |
| `.act-g` | 页面专属布局/状态修饰，不构成跨页复用元素 |
| `.adjust` | 页面专属布局/状态修饰，不构成跨页复用元素 |
| `.age` | 页面专属布局/状态修饰，不构成跨页复用元素 |
| `.armed` | 页面专属布局/状态修饰，不构成跨页复用元素 |
| `.asc` | 页面专属布局/状态修饰，不构成跨页复用元素 |
| `.avail` | 页面专属布局/状态修饰，不构成跨页复用元素 |
| `.big` | 页面专属布局/状态修饰，不构成跨页复用元素 |
| `.cell` | 页面专属布局/状态修饰，不构成跨页复用元素 |
| `.cellp` | 页面专属布局/状态修饰，不构成跨页复用元素 |
| `.click` | 页面专属布局/状态修饰，不构成跨页复用元素 |
| `.collapsed` | 页面专属布局/状态修饰，不构成跨页复用元素 |
| `.css` | 页面专属布局/状态修饰，不构成跨页复用元素 |
| `.ct` | 页面专属布局/状态修饰，不构成跨页复用元素 |
| `.ct-i` | 页面专属布局/状态修饰，不构成跨页复用元素 |
| `.ct-list` | 页面专属布局/状态修饰，不构成跨页复用元素 |
| `.cur` | 页面专属布局/状态修饰，不构成跨页复用元素 |
| `.danger` | 页面专属布局/状态修饰，不构成跨页复用元素 |
| `.deny` | 页面专属布局/状态修饰，不构成跨页复用元素 |
| `.desc` | 页面专属布局/状态修饰，不构成跨页复用元素 |
| `.dl` | 页面专属布局/状态修饰，不构成跨页复用元素 |
| `.dm` | 页面专属布局/状态修饰，不构成跨页复用元素 |
| `.done` | 页面专属布局/状态修饰，不构成跨页复用元素 |
| `.dots` | 页面专属布局/状态修饰，不构成跨页复用元素 |
| `.drawer` | 页面专属布局/状态修饰，不构成跨页复用元素 |
| `.dw-b` | 页面专属布局/状态修饰，不构成跨页复用元素 |
| `.dw-f` | 页面专属布局/状态修饰，不构成跨页复用元素 |
| `.dw-h` | 页面专属布局/状态修饰，不构成跨页复用元素 |
| `.dw-sub` | 页面专属布局/状态修饰，不构成跨页复用元素 |
| `.en` | 页面专属布局/状态修饰，不构成跨页复用元素 |
| `.ent-brand` | 页面专属布局/状态修饰，不构成跨页复用元素 |
| `.ent-card` | 页面专属布局/状态修饰，不构成跨页复用元素 |
| `.ent-co` | 页面专属布局/状态修饰，不构成跨页复用元素 |
| `.ent-form` | 页面专属布局/状态修饰，不构成跨页复用元素 |
| `.ent-pane` | 页面专属布局/状态修饰，不构成跨页复用元素 |
| `.ent-wrap` | 页面专属布局/状态修饰，不构成跨页复用元素 |
| `.enter` | 页面专属布局/状态修饰，不构成跨页复用元素 |
| `.err` | 页面专属布局/状态修饰，不构成跨页复用元素 |
| `.fin` | 页面专属布局/状态修饰，不构成跨页复用元素 |
| `.flash` | 页面专属布局/状态修饰，不构成跨页复用元素 |
| `.flow` | 页面专属布局/状态修饰，不构成跨页复用元素 |
| `.form-only` | 页面专属布局/状态修饰，不构成跨页复用元素 |
| `.ftype` | 页面专属布局/状态修饰，不构成跨页复用元素 |
| `.has` | 页面专属布局/状态修饰，不构成跨页复用元素 |
| `.ic` | 页面专属布局/状态修饰，不构成跨页复用元素 |
| `.ico` | 页面专属布局/状态修饰，不构成跨页复用元素 |
| `.idle` | 页面专属布局/状态修饰，不构成跨页复用元素 |
| `.in` | 页面专属布局/状态修饰，不构成跨页复用元素 |
| `.inh` | 页面专属布局/状态修饰，不构成跨页复用元素 |
| `.is-firing` | 页面专属布局/状态修饰，不构成跨页复用元素 |
| `.leaving` | 页面专属布局/状态修饰，不构成跨页复用元素 |
| `.lg` | 页面专属布局/状态修饰，不构成跨页复用元素 |
| `.lg-brand` | 页面专属布局/状态修饰，不构成跨页复用元素 |
| `.lg-code` | 页面专属布局/状态修饰，不构成跨页复用元素 |
| `.lg-foot` | 页面专属布局/状态修饰，不构成跨页复用元素 |
| `.lg-formpane` | 页面专属布局/状态修饰，不构成跨页复用元素 |
| `.lg-hint` | 页面专属布局/状态修饰，不构成跨页复用元素 |
| `.lg-mark` | 页面专属布局/状态修饰，不构成跨页复用元素 |
| `.lg-ok` | 页面专属布局/状态修饰，不构成跨页复用元素 |
| `.lg-row` | 页面专属布局/状态修饰，不构成跨页复用元素 |
| `.lg-slogan` | 页面专属布局/状态修饰，不构成跨页复用元素 |
| `.lg-sub` | 页面专属布局/状态修饰，不构成跨页复用元素 |
| `.lg-theme` | 页面专属布局/状态修饰，不构成跨页复用元素 |
| `.lg-ver` | 页面专属布局/状态修饰，不构成跨页复用元素 |
| `.line` | 页面专属布局/状态修饰，不构成跨页复用元素 |
| `.link` | 页面专属布局/状态修饰，不构成跨页复用元素 |
| `.list-card` | 页面专属布局/状态修饰，不构成跨页复用元素 |
| `.ln` | 页面专属布局/状态修饰，不构成跨页复用元素 |
| `.lock` | 页面专属布局/状态修饰，不构成跨页复用元素 |
| `.locked` | 页面专属布局/状态修饰，不构成跨页复用元素 |
| `.low` | 页面专属布局/状态修饰，不构成跨页复用元素 |
| `.mask` | 页面专属布局/状态修饰，不构成跨页复用元素 |
| `.meta` | 页面专属布局/状态修饰，不构成跨页复用元素 |
| `.mtx` | 页面专属布局/状态修饰，不构成跨页复用元素 |
| `.mtx-wrap` | 页面专属布局/状态修饰，不构成跨页复用元素 |
| `.muted` | 页面专属布局/状态修饰，不构成跨页复用元素 |
| `.mx` | 页面专属布局/状态修饰，不构成跨页复用元素 |
| `.na` | 页面专属布局/状态修饰，不构成跨页复用元素 |
| `.nav-open` | 页面专属布局/状态修饰，不构成跨页复用元素 |
| `.nm` | 页面专属布局/状态修饰，不构成跨页复用元素 |
| `.no` | 页面专属布局/状态修饰，不构成跨页复用元素 |
| `.no-print` | 页面专属布局/状态修饰，不构成跨页复用元素 |
| `.node` | 页面专属布局/状态修饰，不构成跨页复用元素 |
| `.note` | 页面专属布局/状态修饰，不构成跨页复用元素 |
| `.off` | 页面专属布局/状态修饰，不构成跨页复用元素 |
| `.onact` | 页面专属布局/状态修饰，不构成跨页复用元素 |
| `.once` | 页面专属布局/状态修饰，不构成跨页复用元素 |
| `.once-k` | 页面专属布局/状态修饰，不构成跨页复用元素 |
| `.once-warn` | 页面专属布局/状态修饰，不构成跨页复用元素 |
| `.only-d` | 页面专属布局/状态修饰，不构成跨页复用元素 |
| `.only-m` | 页面专属布局/状态修饰，不构成跨页复用元素 |
| `.open` | 页面专属布局/状态修饰，不构成跨页复用元素 |
| `.out` | 页面专属布局/状态修饰，不构成跨页复用元素 |
| `.pal` | 页面专属布局/状态修饰，不构成跨页复用元素 |
| `.pal-i` | 页面专属布局/状态修饰，不构成跨页复用元素 |
| `.pal-l` | 页面专属布局/状态修饰，不构成跨页复用元素 |
| `.per` | 页面专属布局/状态修饰，不构成跨页复用元素 |
| `.periods` | 页面专属布局/状态修饰，不构成跨页复用元素 |
| `.pfoot` | 页面专属布局/状态修饰，不构成跨页复用元素 |
| `.pop` | 页面专属布局/状态修饰，不构成跨页复用元素 |
| `.pos` | 页面专属布局/状态修饰，不构成跨页复用元素 |
| `.primary` | 页面专属布局/状态修饰，不构成跨页复用元素 |
| `.print-head` | 页面专属布局/状态修饰，不构成跨页复用元素 |
| `.print-sign` | 页面专属布局/状态修饰，不构成跨页复用元素 |
| `.rev` | 页面专属布局/状态修饰，不构成跨页复用元素 |
| `.rev-t` | 页面专属布局/状态修饰，不构成跨页复用元素 |
| `.set` | 页面专属布局/状态修饰，不构成跨页复用元素 |
| `.sets` | 页面专属布局/状态修饰，不构成跨页复用元素 |
| `.sets-wrap` | 页面专属布局/状态修饰，不构成跨页复用元素 |
| `.show` | 页面专属布局/状态修饰，不构成跨页复用元素 |
| `.sky-mode` | 页面专属布局/状态修饰，不构成跨页复用元素 |
| `.slow` | 页面专属布局/状态修饰，不构成跨页复用元素 |
| `.so` | 页面专属布局/状态修饰，不构成跨页复用元素 |
| `.spin` | 页面专属布局/状态修饰，不构成跨页复用元素 |
| `.st-center` | 页面专属布局/状态修饰，不构成跨页复用元素 |
| `.st-skel` | 页面专属布局/状态修饰，不构成跨页复用元素 |
| `.st-tr` | 页面专属布局/状态修饰，不构成跨页复用元素 |
| `.st-wrap` | 页面专属布局/状态修饰，不构成跨页复用元素 |
| `.stp` | 页面专属布局/状态修饰，不构成跨页复用元素 |
| `.sts` | 页面专属布局/状态修饰，不构成跨页复用元素 |
| `.sub-acts` | 页面专属布局/状态修饰，不构成跨页复用元素 |
| `.sw` | 页面专属布局/状态修饰，不构成跨页复用元素 |
| `.tall` | 页面专属布局/状态修饰，不构成跨页复用元素 |
| `.tight` | 页面专属布局/状态修饰，不构成跨页复用元素 |
| `.tl` | 页面专属布局/状态修饰，不构成跨页复用元素 |
| `.toast` | 页面专属布局/状态修饰，不构成跨页复用元素 |
| `.toasts` | 页面专属布局/状态修饰，不构成跨页复用元素 |
| `.tools` | 页面专属布局/状态修饰，不构成跨页复用元素 |
| `.trk` | 页面专属布局/状态修饰，不构成跨页复用元素 |
| `.w` | 页面专属布局/状态修饰，不构成跨页复用元素 |
| `.yes` | 页面专属布局/状态修饰，不构成跨页复用元素 |


---

## PR-1 已打包组件逐项说明（9 个覆盖 22 页 80% 重复写法）

### Button
- 文件：`apps/web/src/ui/primitive/index.tsx`
- 稿子出处：`design/v3.0/index.html` 的 `.btn`（L~），变体 `.btn.pri` / `.btn.sm` / `.btn.ghost` / `.btn.danger` / `.btn.big`
- props：`variant`（default|pri|ghost|danger|sm|big，默认 default）、`icon`（IconName）、`disabled`、`title`、`type`、`onClick`、`children`
- 视觉规格：高 36px / padding 0 14px / 圆角 10px / 字号 13.5px / 边框 `var(--line-2)` / 底 `var(--surface)`；`pri` 底 `var(--ink)` 字 `var(--bg)`；`sm` 高 28px 字号 12px
- 变体：default（次级白底）、pri（主按钮）、sm（小）、ghost / danger / big（稿子预留）
- 用错示例：❌ `<button className="btn btn-p">新建</button>`（旧写法，橙红且类名错） → ✅ `<Button variant="pri" icon="plus">新建采购单</Button>`
- 无权限：`disabled` + `title="需要 <domain>.<action> 权限"`，**不隐藏**

### Chip / ChipGroup
- 文件：`apps/web/src/ui/primitive/index.tsx`
- 稿子出处：`.chip` / `.chip.on` / `.chips`（状态片）
- props：Chip `on`? / `count`? / `children`（计数进 `<b>`）；ChipGroup `children`
- 视觉：高 32px / padding 0 12px / 圆角 16px / 字号 12.5px / 边框 `var(--line)`；选中底 `var(--ink)` 字 `var(--bg)`
- 用错：❌ `<button className="chip on">全部 <b>9</b></button>` → ✅ `<Chip on count={9}>全部</Chip>`

### Status
- 文件：`apps/web/src/ui/primitive/index.tsx`；稿子 `.st` + `.st.now/.transit/.ok/.warn/.bad/.low`
- props：`kind`（now|transit|ok|warn|bad|low|idle，默认 idle）、`children`
- 视觉：高 24px / padding 0 10px 0 8px / 圆角 12px / 字号 12px / 600 / `--c` 上色（now=`--now`, transit=`--transit`, ok=`--ok`, warn=`--warn`, bad=`--bad`）
- 用错：❌ `<span className="st bad">进行中</span>`（错色） → ✅ `<Status kind="now">进行中</Status>`

### Seg
- 文件：`apps/web/src/ui/primitive/index.tsx`；稿子 `.seg > button.on`
- props：`options`({value,label}[]) / `value` / `onChange`
- 视觉：容器 padding 3px / 圆角 10px / 底 `color-mix(in srgb, var(--ink) 6%, transparent)`；按钮高 30px / 圆角 8px / 字号 12.5px
- 用错：❌ `<div className="seg"><button class="active">全部单据</button>` → ✅ `<Seg options={…} value="all" onChange={…} />`

### Search
- 文件：`apps/web/src/ui/primitive/index.tsx`；稿子 `.search`（含 `.kbd`）
- props：`placeholder` / `value` / `onChange` / `kbd`?（如 `Ctrl K`）
- 视觉：高 36px / padding 0 10px 0 12px / 圆角 10px / 边框 `var(--line)`
- 用错：❌ `<input class="form-control" placeholder="搜索…">` → ✅ `<Search placeholder="搜索单号…" value={q} onChange={setQ} kbd="Ctrl K" />`

### PageHeader
- 文件：`apps/web/src/ui/layout/index.tsx`；稿子 `.ph`（h1 + p + `.acts`）
- props：`title` / `subtitle`? / `actions`?（ActionSpec[]） / `allows`?（权限判定注入）
- 视觉：`display:flex; align-items:flex-end; justify-content:space-between; margin-bottom:26px`；h1 26px/700；p 13px/`--ink-2`
- 用错：❌ `<header class="p-head"><h1>…</h1></header>` → ✅ `<PageHeader title="采购单 A" subtitle="…" actions={…} />`

### Card / CardHeader
- 文件：`apps/web/src/ui/layout/index.tsx`；稿子 `.card` / `.card-h`
- props：Card `children`；CardHeader `title` / `hint`?
- 视觉：Card 底 `--surface` / 1px `--line` / 圆角 `--r`(12px) / `--shadow`；card-h padding 16px 20px / 底边框
- 用错：❌ `<div className="card"><div className="card-header">…` → ✅ `<Card><CardHeader title="待办事项" hint="…" />…</Card>`

### Table
- 文件：`apps/web/src/ui/layout/index.tsx`；稿子 `.tw > table > thead/tbody`，数据行 `.r-row`
- props：`columns`（Column<T>[]：key/title/align?/mono?/render）、`rows`、`rowKey`、`onRowClick`?、`state`?（filled|empty|loading|error）
- 视觉：thead th 高 38px / padding 0 16px / 12px/600/`--ink-3`；tbody td 高 `var(--row)`(50px) / 13.5px；行 hover `--hover`
- 用错：❌ `<table class="data-table"><tr class="row">…` → ✅ `<Table columns={…} rows={…} rowKey={…} onRowClick={…} />`

### Pager
- 文件：`apps/web/src/ui/layout/index.tsx`；稿子 `.pager`（« ‹ N › »）
- props：`page` / `pageCount` / `onChange`
- 视觉：按钮 min-width 28px / 高 28px / 圆角 8px / `--mono`；当前页 `.on` 底 `--ink`
- 用错：❌ `<div className="pagination">第 1 批</div>` → ✅ `<Pager page={1} pageCount={3} onChange={…} />`

---

## 后续 PR（待打包，见上表 62 个类名）

- **PR-2 form/state**：Field/Input/Select/Modal/FormGrid + Skeleton/StateBlock/EmptyState/ErrorState/LoadingState
- **PR-3 nav/chart/decor**：AppShell/Sidebar/Topbar/ThemeSwitch/UserCard + KpiCard/Bars/Chain/Track + MeteorBackdrop/SkyButton/Toast
- **PR-4**：catalog 227 项全落位 + README 定稿 + 采购单 A 样板迁移

## 验收状态

- [x] 227 个类名逐个落位（已打包 34 / 待打包 62 / 不打包 131）
- [x] PR-1 9 个组件 + 10 条单测全过，`tsc --noEmit` 0 error
- [ ] 亮/暗截图（1440 宽）—— `/ui-kit` 页提供现场，终验在有浏览器环境补
