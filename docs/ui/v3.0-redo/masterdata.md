# 主数据四页（`products` / `customers` / `suppliers` / `processors`）

> 22 页 IA 的第 17–20 页，**第三批改用 `ui/ListPage` 骨架填的页**（前两张：`api-integration`、`audit-logs`）。
> 四页共用同一个组件 `apps/web/src/pages/masterdata/MasterdataPage.tsx`（按 `kind` 分叉），
> 物理上无法拆成四个 PR，所以合并成一条记录。
> 稿子：`design/v3.0/index.html` 的 `simple()`（L1653）与四个 `PG` 定义（L1660–1671）。

## 改前 / 改后

| | 改前 | 改后 |
| --- | --- | --- |
| 骨架 | 自写 `<section className="page-body">` + `.p-head` + `.toolbar` + `div.card.list-card` + `<table>` | `ui/ListPage`：页头 / 工具栏 / 表格 / 页脚 |
| 页头 | `.p-head` 手写 h1 + `.sub` + 自拼 `button.btn.pri`（按钮在标题**下方**的流里） | `PageHeader` + `actions`：标题左、按钮右（稿子 `.ph > .acts` 的位） |
| 搜索框 | `<input className="search">`（直接给 input 挂 `.search`，没有胶囊外框） | `Search`：`.search` 胶囊 + 图标 + 真 input |
| 公司筛选 | 原生 `<select className="sel">` | `Select` 组件（同样画 `.sel`，但类名在 `ui/` 里） |
| 表格 | 手写 `<thead>/<tbody>` + 三行 `st-tr` 状态行 | `Table` + `columns`；四态交给 `StateBlock` |
| 行 | `<tr className="r-row click">` + 手写键盘可达 | `onRowClick`（骨架加 `r-row click`） |
| 对接人 | `<span className="tag primary"><Icon name="star" size={11}/>…` | `<Tag tone="primary" icon="star">` |
| 页脚 | 「本页 N 条」+ `BatchPager` | 「共 N 条 · &lt;稿子 foot 原文&gt;」+ `BatchPager` |
| 空态 | 一种（筛空 / 真空都写同一句） | 两种：筛空 → 「没有符合条件的记录」+「清除筛选」；真空 → 稿子 `EMPTY` 原句 |
| 新建 / 编辑表单 | `card form-card` 内联卡（**保留**，见「有意差异」） | 同左，改从 `ListPage` 的 `beforeCard` 插槽进 |
| 详情面板 | `<section className="card detail">`（**保留**） | 同左，改从 `ListPage` 的 `children` 插槽进 |

## 页脚口径

稿子 `tableCard()` 的页脚是 `共 ${total} 条${foot ? ' · ' + foot : ''}`，`foot` 四页各不同：

| 页 | 稿子 `foot` |
| --- | --- |
| 商品资料 | 点击行查看详情与关联批次 |
| 客户档案 | 点击行查看对接人与消费流水 |
| 供应商档案 | 点击行查看对接人 |
| 加工厂档案 | 点击行查看报价与对接人 |

主数据是 `PageQuerySchema` 游标分页、后端不返回 `total`，所以只有 `nextCursor === null`
（确实没有下一批）时才敢写「共」，否则写「本页」——与 D10 里「只在能算准时画数」同一条纪律。

## 8 关实测

| 关 | 命令 | 结果 |
| --- | --- | --- |
| 1 颜色 | `pnpm ui:colors` | ✓ 亮暗各 7 项 |
| 2 逐字副本 | `pnpm ui:verbatim` | ✓ 523 条 |
| 3 不许自己拼零件 | `pnpm ui:component-only --files MasterdataPage.tsx` | ✓ **新增 0 处**；`component-only.json` 本页额度 **37 → 21** |
| 4 Tailwind 死色 | `pnpm ui:tailwind --files <四页>` | ✓ 无新增 |
| 5 文字锚点 | `pnpm ui:parity products`（四页各跑） | ✓ 四页全 PASS（标题 / 表头逐字） |
| 6 结构签名 | `pnpm ui:structure <四页>` | ✓ 四页全 PASS，缺口都只 2 项（`field` `tools`，在 baseline 里） |
| 7 结构序列 | `pnpm ui:dom --only products …` | — 本机无 Postgres / `.env` / docker，跑不了 |
| 8 像素 | `pnpm ui:pixel --only products …` | — 同上 |

第 6 关这四页**没有**依赖「顺 import 解析 `ui/**`」那条补丁（#553）：`tag` / `primary`
仍由详情面板里那段手写标签撑着，`field` / `tools` 本来就在 `baseline`。
等详情面板也组件化之后，这四页会变成和 `/audit-logs` 一样的处境，那时才需要 #553。

## 为什么只降到 21 而不是 0

剩下的 21 处全在**内联表单**（`EntityForm`）与**详情面板**（`MasterDetail`）里：
`card form-card`、`card-h`、`btn btn-ghost`、`btn pri`、`card detail`、`btn btn-s`、`tag primary`。

要收干净，`ui/` 还差两件东西：

1. `Button` 没有 `sm` 尺寸（稿子 `btn sm`，详情面板头部的「编辑 / 删除」用的就是它）；
2. `Card` 只有裸 `.card`，没有「`.card` + `.card-h` + 内容 + `.acts`」这种带头的卡片形态。

这两件补上就能把表单与详情面板也搬进 `ui/`，本页额度可打到 0。已登记进 `decisions.md` 的 D11。

## 顺手补的 `ui/` 缺口（4 处，全部向后兼容）

| 文件 | 改动 | 为什么 |
| --- | --- | --- |
| `ui/layout/index.tsx` | `Table` 行可点时加 `click` 类（原来只 `r-row`） | 稿子 `masterAttr()` 给行挂的是 `class="click"`；`.click` 才有 `cursor:pointer` 与 hover 高亮，少了它「点得动」这件事在视觉上不存在 |
| `ui/primitive/index.tsx` | `Tag` 加可选 `tone?: 'primary'` | 稿子的对接人是 `.tag.primary`（带星标），`Tag` 原来只有裸 `.tag` |
| `ui/page/ListPage.tsx` | 加 `beforeCard` / `children` 两个插槽 | 主数据的新建表单要落在表格**上方**、详情面板要落在**下方**，且都得在 `.wrap` 的内边距里；骨架没插槽，页面就只能再包一层 `.wrap` |
| `styles/app-v30-ext.css` | `.search input` 补 200px 宽与去默认边框 | 稿子 `.search` 只给旧的 `<span>` 定过 `min-width`，换成真 `<input>` 后输入框缩到 placeholder 那么窄（D11 登记的缺口三之一）。修完搜索框 199px → 252px |

## 有意差异

1. **四态走骨架的 `.st-block`**（四分支常驻），不是稿子 `tableCard()` 的 `tbody` 三行 —— 与 `api-integration`、`audit-logs` 同一条选型的后果；
2. **新建表单仍是内联卡、不是弹窗**：稿子这四页 `head()` 里没有按钮，新建入口是本仓后加的（#432）；改成弹窗会把 13 个字段 + 报价区挤进一个浮层，先保持内联；
3. **客户 / 供应商 / 加工厂多两列占位**（「价目 / 历史销售 / 历史采购 / 加工单 / 报价」）：契约的列表接口不返回这些数，逐行调 `*/summary` 属 N+1，占位 `—` + `title` 说明缺口（#432）。稿子这四页只有 3 列，这是**已知的、有意的**多列；
4. **页脚写「共」还是「本页」**：见上「页脚口径」。

## 7 / 8 关补跑

```bash
# 需要 Postgres + .env（apps/api 起得来）
pnpm --filter @qingdan/api dev            # 另开一个终端
pnpm --filter @qingdan/web dev
node tools/ui-parity/dom.mjs --only products,customers,suppliers,processors
node tools/ui-parity/pixel.mjs --only products,customers,suppliers,processors
```

`tools/ui-parity/pixel.json` 里这四页没有棘轮条目，第一次跑请用 `--rebase` 记基线。
