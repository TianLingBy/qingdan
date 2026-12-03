# API 与集成（`api-integration`）

> 22 页 IA 的最后一页，也是 **第一张改用 `ui/ListPage` 骨架填的页**。稿子
> `design/v3.0/index.html` 的 `PG['api-integration']`（L1821–1837）+ `tableCard()`（L1541）
> + 两个弹窗（`openKey()` L1977、`showOnce()` L2000）。
>
> 前五张单据页走的是「照稿子把 DOM 逐节点搬进 tsx」；`#510` / `#511` 合入
> `apps/web/src/ui/` 之后口径换了 —— `docs/ui/page-recipes.md` 第 12 条写明
> 「页面文件里不许出现 `card` / `btn` / `table` / `thead` / `chip` 等原语类名」。
> 这一页按新口径重做，**表头 / 状态片 / 空态文案仍逐字照稿子与 `anchors.json`**。

## 改前 / 改后

| | 改前 | 改后 |
| --- | --- | --- |
| 骨架 | 自写 `<section>` + `<div className="card">` + `<table>`（Tailwind 版式） | `ui/ListPage`（页头 / 工具栏 / 表格 / 页脚四段） |
| 页头 | `.p-head` + eyebrow「系统 · 外部集成」+ 自拟副标题 | 标题「API 与集成」+ 稿子原句 + 右上「新建密钥」（`pri` + `plus`） |
| 工具栏 | 无（只有卡片表格） | 搜索框（`搜索密钥名称、授权范围…`）+ 三档状态片 + 右侧 `shield` 提醒 |
| 状态片 | 无 | 全部 / 生效中 / 已吊销，条数只在能算准时画（D10） |
| 表格 | 6 列，授权范围显示「商品(1)」这类中文标签 | 6 列，授权范围改成契约里的 `域.动作`（`inventory_qty.read`），`mono` |
| 状态 | `active`/`revoked` 两档文案，绿色/灰色文字 | `Status` 徽标：生效中 `.st.ok`、已吊销 `.st.bad`、已过期灰档 |
| 行内动作 | 只有「撤销」一个按钮，点了就发 `DELETE` | 已吊销 → 「新建」；生效中/已过期 → 「吊销」**两段式**（3 秒内再点才发请求） |
| 新建 | 自绘浮层（`fixed inset-0` + Tailwind） | `FormModal`：名称 + 有效期（90 天 / 180 天 / 1 年）+ 授权范围勾选片 |
| 一次性密钥 | 自绘浮层 | `Modal` + 稿子的 `.once` / `.once-k` / `.once-warn`，复制后按钮变「已复制」 |
| 四态 | `tbody` 三行 `st-tr` | 骨架的 `.st-block`（`<div data-state>` 四个分支常驻），见「有意差异」1 |
| 页脚 | 无 | 「共 N 条」；游标还有下一页时补「（仅显示最近 100 枚）」 |

## 8 关实测

| 关 | 命令 | 结果 |
| --- | --- | --- |
| 1 颜色 | `pnpm ui:colors` | ✓ 亮暗各 7 项 |
| 2 逐字副本 | `pnpm ui:verbatim` | ✓ 523 条 |
| 3 不许自己拼零件 | `pnpm ui:component-only --files <本页>` | ✓ **新增 0 处**（额度 7 → 实际 0，见「有意差异」5） |
| 4 Tailwind 死色 | `pnpm ui:tailwind` | ✓ 无新增（改前这一页正是 Tailwind 版式） |
| 5 文字锚点 | `pnpm ui:parity api-integration` | ✓ PASS（此前「缺 1 项：筛选项『已吊销』」，是 `check.mjs` 最后一页红） |
| 6 结构签名 | `pnpm ui:structure --files <本页>` | ✓ PASS，缺口 12 → 7（全在 `baseline` 里） |
| 7 结构序列 | `pnpm ui:dom --only api-integration` | — **本机跑不了，见下** |
| 8 像素 | `pnpm ui:pixel --only api-integration` | — **本机跑不了，见下** |

### 第 6 关还缺的 7 个类名，是骨架替页面画了

`structure.mjs` 扫的是**页面源码里的字符串**，认不出 `ui/` 组件内部的类名。这一页剩下的
`chips` / `field` / `grow` / `rowacts` / `st` / `tools` / `cancel` 全部由 `ListPage` /
`Search` / `ChipGroup` / `SubActions` / `Status` 在 `apps/web/src/ui/**` 里写，页面本身只剩
一处 `className="note"`（工具栏右侧的 shield 提醒，`note` 不在第 3 关的原语清单里）。

这正是「页面只填 props」的代价：结构关把「页面没写」当成「页面没做」。等 `structure.mjs`
能解析 import（或在 `ui/` 里给每个骨架标注它产出的类名）再收口，别为了变绿把类名抄回页面。

### 第 7 / 8 关为什么这次跑不了

同第六页：这两关要真浏览器 + 真后端，本机没有 Postgres / `.env` / docker，api 与 web 起不来。
补跑命令与预期：

```bash
node tools/ui-parity/login.mjs --app-base http://127.0.0.1:5173 --phone 10000000001 --code 000000
node tools/ui-parity/dom.mjs   --only api-integration --app-base http://127.0.0.1:5173
node tools/ui-parity/pixel.mjs --only api-integration --app-base http://127.0.0.1:5173
```

预期：第 7 关会报**两处结构性差异**（不是数据行数）——

1. 稿子 `#dyn` 下是 `div.tools` + `div#tbl`，骨架是 `div[data-state] > div.st-block.st-filled`；
2. 稿子的四态在 `tbody` 三行，骨架在四个 `.st-block` 并列块。

这两条是选型的直接后果，不是漏做；第 8 关（像素）只用来发现「整块塌掉」。

## 截图

| 文件 | 是什么 |
| --- | --- |
| `docs/screenshots/api-integration-after.png` | 1440×1000 列表页（三枚密钥：生效中 ×2 + 已吊销 ×1，正好覆盖三种行内动作与 D10 统计片） |
| `docs/screenshots/api-integration-modals.png` | 两个弹窗：新建（名称 / 有效期 / 25 个域勾选片）与「Token 已创建」（`.once` + 复制） |

两张都是**离线渲染**：页面 SSR 成静态 HTML + 真 CSS（`tokens-v30` / `app-v30` / `app-v30-ext`
\+ Tailwind preflight 的 input 重置），再套 `.page` 外壳截图。本机没有后端，所以没有 `-before` 对照图，
也没有真浏览器联调图 —— 实测数字：行高 50px、表头 42px、页脚 12px、工具栏单行 36px、
无横向溢出；弹窗 460×570（新建）与 460×287（已创建），都不溢出。

## 有意差异

1. **列表四态走骨架的 `.st-block`，不是稿子 `tableCard()` 的 `tbody` 三行**。
   稿子两种都在用：列表页挂 `tbody`，面板页挂容器。`#511` 的 `ListPage` 对所有列表页
   统一用后者（`StateBlock`，四分支常驻、只切 `data-state`）。改前这一页本来就是
   `tbody` 三行 —— 换骨架等于换实现，页面上看到的是同一件事（空 / 加载 / 错误 / 有数据）。
2. **授权范围写 `域.动作` 而不是中文标签**。稿子演示值就是 `inventory_qty.read` 这种串，
   也是 `CreateApiTokenInput.scope` 里真正发出去的东西；改前写成「库存数量(2)」，
   看的人无从知道这枚密钥到底能调什么接口。超 3 项收成「…共 N 项」，完整串仍可搜索。
3. **「有效期」是新增的输入**（稿子有、改前没有）。改前创建时一律 `expiresAt: null`
   （永不过期），而契约 `CreateApiTokenInput` 本来就收 `expiresAt`。默认 90 天。
4. **吊销改成两段式**。改前点「撤销」直接发 `DELETE`，误点即毁一枚密钥；
   稿子 `revokeKey()` 是「再点一次」（`S.arm` + 3 秒自动回退）。这里照稿子做，
   第二次点击时按钮文案变「确认吊销」——稿子不改文案只 toast，本仓没有 toast 容器，
   只能把话说在按钮上。
5. **第 3 关额度没有跟着上调**。改前这一页有 7 处手写原语（`card` / `btn` / `thead` …），
   现在是 0 处；`tools/ui-parity/component-only.json` 里那条 `7` 是存量上限，
   本页没有动它（`tools/` 归负责人），下次谁跑 `--rebase` 会自动把它收下来。
6. **`GET /api/v1/openapi.json` 那行小字保留**。稿子没有这块，但这一页是「外部系统怎么接」
   的唯一入口，删了等于让人去翻代码。放在列表下方，独立 `<p class="note">`。

## 数据口径

- **列表**：`GET /api/v1/api-tokens?limit=100`（敏感读，必记审计），**游标续批**：
  - `useInfiniteQuery` + `getNextPageParam = nextCursor`，`cursor` 原样带给后端；
  - 不做页码器（`page-recipes.md` 本页页脚也只写「共 N 条」）；
  - 状态片条数只在全部批都加载完（`nextCursor === null`）且未按状态筛时画（D10）；
  - 有未加载的批时，页脚写「（已加载 N 枚，还有更早的未加载）」，工具栏给「加载下一批」。
- **搜索/状态筛选**只在这**已加载的批**里生效（后端 `PageQuerySchema` 没有 keyword / status）：
  - 本批没命中而后面还有批 → **自动续批**（上限 20 批，防呆；到顶把方向盘交回用户）；
  - 空态分两支：还有未加载的批 → 「已加载的 N 枚里没有…」+「加载下一批继续找」；
    全部加载完 → 「没有符合条件的记录」+「已加载全部 N 枚」。
  - 2026-12-02 验收打回的就是这一条：目标在第 2 批时页面说「没有符合条件的记录」，
    且没有任何入口能翻过去（见下面「复验」）。
- **创建**：`POST /api/v1/api-tokens`，`scope` = 勾中域 × 我在该域持有的动作，
  服务端仍会校验「⊆ 创建人授权」。明文 `secret` 只在这一次响应里出现。
- **吊销**：`DELETE /api/v1/api-tokens/{id}` + `If-Match`（`version`）。428 / 409 / 403
  各有各的人话（`describeError()`），不把错误码直接摔给用户。

## 测试

`apps/web/src/pages/api-integration`：**11 passed**（SSR 静态渲染）。

- 首屏未取数：`data-state="loading"` 且无 `r-row`；
- 六列表头 + 三档状态片逐字（`anchors.json` 真源，改了会连带第 5 关一起红）；
- 一行数据：名称 / `inventory_qty.read` / 生效中 / `2027-03-31` / 「共 1 条」/ 统计片 `<b>1</b>`；
- 已吊销行只出「新建」、不出「吊销」；
- `nextCursor` 非空时统计片不画数、页脚写「已加载 1 枚，还有更早的未加载」并给加载入口；
- 空列表：`data-state="empty"` + 稿子 `EMPTY['api-integration']` 两句原文；
- 无 `api_integration.create` 时「新建密钥」置灰；
- **跨批回归（2026-12-02 复验新增）**：两批拼接后下一页的密钥照常出现 / `filterTokens` 能在
  已加载的批里命中第 2 批的目标 / 目标未加载时不说「没有」而是给入口 / `listApiTokens('c2')`
  把 cursor 原样带给后端。

## 复验（2026-12-03，联调环境）

环境：本地起 `apps/api`（pglite + 演示种子）+ `vite dev`，`login.mjs` 拿到真实登录态；
造 121 枚密钥（目标「目标密钥（在第 2 批）」最早创建 → 落在第 2 批）。

| 验什么 | 结果 | 证据 |
| --- | --- | --- |
| 首屏 | 100 枚、页脚「共 100 条（已加载 100 枚，还有更早的未加载）」、工具栏「加载下一批」 | `api-integration-tokens-1.png` |
| 搜第 2 批的目标 | 自动续批后命中，`共 1 条`，统计片变为 121 / 121 / 0 | `api-integration-tokens-2.png` |
| 搜不存在的词 | 扫完 121 枚后「没有符合条件的记录 / 已加载全部 121 枚」 | `api-integration-tokens-3.png` |
| 两段式吊销 | 未回归（本 PR 未动这段） | — |
| 第 7 关 `dom.mjs` | **8 处差异**，全部在骨架层（见下） | `decisions.md` D12 |
| 第 8 关 `pixel.mjs` | 45.04%（原口径）/ 44.61%（等数据落表后重跑） | `api-integration-pixel.png` |

**第 7 关的 8 处差异不在这页的列表逻辑里**，是 `ui/ListPage` 与稿子的形状差：

1. 稿子是 `main.page > div#dyn[data-state] > (div.tools, div#tbl > div.card.list-card)`，
   骨架只有 `div.wrap > (div.ph, div.tools, div.card)` —— **少两层匿名 div**，
   于是第 7 关逐节点比对时整棵子树错位（`/1/0` 起，期望 `div` 实得 `label`）；
2. 列表页四态：稿子把 `data-state` 挂 `tbody`、三个状态写在 `tbody` 里的 `st-tr` 行，
   骨架统一用面板页的 `.st-block` 四分支（D11 已登记）。

这两条都不是本 PR 引入的（`ui/ListPage` 是 #548 的产物），要改是**骨架 v2**的事，
会同时影响 #554 / #555 两张未合的单，所以按 D12 报负责人，不在本页里塞 wrapper 骗过工具。

**第 8 关的数字要先拆开看**：稿子基线的左侧栏是「系统」分组（操作日志 / API 与集成 / 设置中心、
角标 16），实现是全量 22 页导航（角标 13 / 6 / 1）——整页比像素时左侧 200px 全部算差异。
记录值 11.098% 是部署环境的数，联调环境外壳不同，两者不可比；这个关只用来发现「整块塌掉」。
