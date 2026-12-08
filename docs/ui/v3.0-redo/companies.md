# 公司管理（`/companies`）

> 组织组的第一张填表页，**第四张改用 `ui/ListPage` 骨架的页**（前三张：`api-integration`、
> `audit-logs`、主数据四页）。
> 稿子：`design/v3.0/index.html` 的 `PG.companies`（L1794）—— 只调了 `head()` 与 `tableCard()`，
> 没有 `tools()`，也就没有搜索框与状态片。
> 指令集：`docs/ui/page-recipes.md`「公司管理」段（表头三列逐字、右上「新建子公司」、页脚共 N 条）。

## 改前 / 改后

| | 改前 | 改后 |
| --- | --- | --- |
| 骨架 | 自写 `<section className="space-y-4">` + `.p-head` + `div.card.list-card` + `<table className="w-full …">` | `ui/ListPage`：页头 / 表格 / 页脚 |
| 页头 | `.p-head` 手写 h1 + `.sub` + 自拼 `button.btn.btn-p`（还带着 Tailwind 的 `space-y-4`） | `PageHeader` + `actions`（标题左、按钮右，稿子 `.ph > .acts` 的位） |
| 新建表单 | 内联 `.panel`（`panel-h` + `input.search` + 三个 `btn`），从页头下方挤出 | `FormModal`（`.modal` + `.fm` + `.acts`），按钮在页头右侧 |
| 改名 | 行内直接把名称键改成 `<input>`，保存/取消两个 `btn.btn-s` 挤在操作列 | 行内 `Button variant="sm"` → 打开 `FormModal`（公司码只读展示） |
| 表格 | 手写 `<thead>/<tbody>` + 三行 `st-tr` 状态行 | `Table` + `columns`；四态交给 `StateBlock` |
| 提示 | `p.bg-emerald-50` / `p.bg-rose-50`（Tailwind 死色） | `Alert kind="ok"`（`.alert.alert-ok`）+ 表单字段行内错误 |
| 时间列 | `updatedAt.slice(0, 19).replace('T', ' ')` —— **把 UTC 当本地时间画** | `formatShanghaiDateTime()`（`lib/date.ts`，见下「变基对账」） |
| 页脚 | 「D15/D51 说明」+「共 N 家」两个 `<span>` | `共 N 家 · 公司间数据隔离（D15），写操作必记审计（D51）` |
| 空态 | 手写 `div.st-box` + `Icon name="pin"` | `EmptyState icon="building"`，文案换成稿子 `EMPTY.companies` 原句 |

## 与稿子的三处差异

1. **多一列「操作」**。稿子 `tableCard()` 只画公司码 / 名称 / 更新时间三列 —— 演示里没有改名入口。
   但 `PATCH /companies/{id}`（强 ETag，D60）在冻结契约里、公司码又不可改（D16），
   不给入口等于这条端点永远上不了线，所以第四列放「改名」。第 5 关只校验三列表头逐字，
   多一列不影响。
2. **页脚单位是「家」不是「条」**。`tableCard()` 是通用模板「共 N 条」，这页数的是公司；
   改前就是「共 N 家」，沿用它，不为了对齐模板把中文改别扭。
3. **名称列挂「当前」**。稿子 `d[1] === S.company` 时追加 `<span class="st ok">当前</span>`，
   实现读顶栏切换器的 `useActiveCompany().companyId` —— 只有「选中某一家」时才挂，
   「全部公司」状态下不挂（否则每家都是「当前」）。

## 两个真 bug（不是版式问题）

### 1. 更新时间把 UTC 当本地时间

改前 `company.updatedAt.slice(0, 19).replace('T', ' ')`：后端给的是 UTC ISO，切出来直接当本地画，
东八区看比实际早 8 小时。与 `#554` 审计日志同一处 bug（那边叫 `formatAuditTime`）。
两边各修一次之后，本 PR 先把口径收到 `apps/web/src/lib/time.ts` 的 `formatLocalDateTime()`；
**2026-12-07 变基时与 main 的 `#579` 撞车**：那边已经用 `apps/web/src/lib/date.ts` 的
`formatShanghaiDateTime()`（显式 `Asia/Shanghai`）做完了同一件事。同一个函数留两份实现迟早分叉，
所以本 PR 删掉自己那份 `lib/time.ts`（+ 单测），改用 `formatShanghaiDateTime()`。

### 2. 版本冲突是死胡同

改名走 `If-Match`（D60）。改前 409/428 只把「版本冲突，请刷新后重试」丢在页头，
用户关掉重开还是同一个 `version`，再点保存还是同一个错 —— 表单里填的内容也白填。
现在 `isStaleVersionError(e)` 命中时先重取列表、把**最新 `version` 接上**，
提示「已取回最新版本（vN），核对后再点保存」，第二击就能过。

## 8 关实测

| 关 | 命令 | 结果 |
| --- | --- | --- |
| 1 颜色 | `pnpm ui:colors` | ✓ 亮暗各 7 项 |
| 2 逐字副本 | `pnpm ui:verbatim` | ✓ 523 条 |
| 3 不许自己拼零件 | `pnpm ui:component-only --files CompaniesPage.tsx` | ✓ **新增 0 处**；`component-only.json` 本页额度 **22 → 0** |
| 4 Tailwind 死色 | `pnpm ui:tailwind --files CompaniesPage.tsx` | ✓ 无新增（改前的 `bg-emerald-50` / `space-y-4` 一并清了） |
| 5 文字锚点 | `pnpm ui:parity companies` | ✓ PASS（标题 + 表头三列逐字） |
| 6 结构签名 | `pnpm ui:structure CompaniesPage.tsx` | ✓ PASS，**缺口 0**（baseline 里的 `ok` `st` `st-block` `st-filled` 现在都由组件画） |
| 7 结构序列 | `pnpm ui:dom --only companies` | **28 处**，全部是已登记差异（见下） |
| 8 像素 | `pnpm ui:pixel --only companies` | ✓ **4.037%**（棘轮记录 6.529%，只许降） |

### 第 7 关：28 处差异的分布

先修了一处**场景配置**：`cases.json` 里 `companies-light` 的 `appRoot` 是
`main .page, main > section`，而这页换骨架后的根节点是 `main > div.wrap` —— 和 `#550`
给 `api-integration` 补的那一处同因（`ui/ListPage` 的根是 `.wrap`）。
所以补成 `main .page, main > section, main > .wrap`。**这是改 `tools/ui-parity/cases.json`，
按 #444 的规矩知会负责人**（不改的话这页等于没被第 7 关看过）。

补上之后 28 处，逐类拆：

| 类别 | 处数 | 说明 |
| --- | --- | --- |
| 骨架形状 | 12 | 稿子 `card.list-card` 直挂 `tableCard()`；`ui/ListPage` 中间多了 `div[data-state]` 与 `.st-block`（D12），另外加载 / 空 / 错三个分支常驻 DOM 也算「多出来的节点」 |
| 演示数据 vs 库里数据 | 11 | 稿子 `PG.companies` 演示 `XC` / `HD`、2026-11-18；库里是 `0001` / `0002`、今天 |
| 本页多出来的入口 | 2 | 右上「新建子公司」（稿子 `head()` 没传第三参）、每行「操作」列的「改名」 |
| 页脚文案 | 1 | 稿子「共 N 条」；本页「共 N 家 · D15/D51」 |
| 名称列 `当前` 徽标 | 1 | 只在顶栏选中某一家时出现，截图那次是「全部公司」 |
| 行类名 | 1 | 稿子每行都是 `tr.r-row`；`ui/Table` 只在行可点时挂 `r-row click`，本页行不可点（改名走按钮），所以没有这个类 |

列没串、表头没错字 —— 28 处没有一处是错位。

## 测试

`apps/web/src/pages/companies/CompaniesPage.test.tsx`：**12 passed**（SSR 静态渲染）。

- 三列表头逐字 + `card list-card` 在（`list-card` 是表头粘性 / 首末列内边距的前提）；
- **F8**（main `#579` 写的）：更新时间按 `Asia/Shanghai` 格式化，`18:00Z` → `次日 02:00:00`；
- **F10**（main `#579` 写的）：创建 / 改名后同步失效 `['admin','companies']`、
  `companyDirectoryQueryKey`、`authKeys.me` 三处；
- 「当前」徽标：顶栏选中那家才挂，`全部公司` 时不挂；
- 空列表：稿子 `EMPTY.companies` 两句原话；
- 首屏未取数：`data-state="loading"` 且无 `r-row`；
- 无 `company.update`：「改名」置灰 + `title` 写明缺哪个权限点。

## 累计口径

`companies` 是本轮第一张**额度直接打到 0** 的页（`22 → 0`）：这一页没有内联详情面板、
没有自定义表单卡，`ui/` 现有的 `ListPage` + `FormModal` + `Alert` + `EmptyState`
已经够填，不用像主数据四页那样留 21 处。
