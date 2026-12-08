# v3.0 前端重做 · 第一批（单据 5 页 + 冲正页）

本目录是 #431「重做第一批」的全部验收材料。一页一份记录（改了什么、与稿子逐块对照的结论、
有意差异及理由），外加两份横向材料。

## 先看这两份

| 文件 | 看什么 |
| --- | --- |
| `parity-audit.md` | 机器逐块对照的方法与结果：**列表**六页 132 项（一致 / 数据依赖 / 已登记 / 真不一致）+ **详情**五页 × 8 块（有 / 已登记 / 等后端 / 缺） |
| `decisions.md` | **待拍板清单 D1–D8** —— 重做期间遇到的所有「不是我能单方面定」的口径问题 |

## 六页

| 页 | 记录 | 截图（1440×1000 同宽） | PR | 与稿子的差别 |
| --- | --- | --- | --- | --- |
| 采购单 A（样板） | `purchase.md` | `purchase-{before,after,proto}.png` + `purchase-after-detail.png` | #481 | 少「导出 CSV」（#425 本期不接） |
| 加工单 B | `processing.md` | `processing-{before,after,proto}.png` + `processing-after-detail.png` | #482 | 表头不可排序（契约无 sort） |
| 销售单 E | `sales.md` | `sales-{before,after,proto}.png` + `sales-after-detail.png` | #490 | 少「毛利率」列、少「待审批」片（均登记 waiver） |
| 内部交易单 N | `internal.md` | `internal-{before,after,proto}.png` + `internal-after-detail.png` | #491 | 表头不可排序（契约无 sort） |
| 结算单 C | `settlement.md` | `settlement-{before,after,proto}.png` + `settlement-after-detail.png` | #493 | 多「提成比例配置」按钮（唯一入口）、不可排序 |
| 冲正单据 R/S/I | `reversals.md` | `reversals-{after,proto}.png` | #494（同 PR） | **三栏只读 vs 同页分栏 + 表格**，见 D6 |

`*-after-detail.png` 是**点开一行之后**的样子（详情面板已滚到顶），五张分别停在五个不同的当前站：
A「进行中」/ B「进行中」/ E「已完成」/ N「在途」/ C「待确认」，用来验状态轨道。

## 复跑

```bash
# 1. CI 门禁（只需源码，不用起服务）
node tools/ui-parity/check.mjs

# 2. 机器逐块对照（要起联调环境 + 种四态数据）
npx tsx .tmp/e2e-v013/server.ts &                 # API :3000
pnpm -C apps/web dev --port 5173 &                # Web :5173
# 无头 Chrome --remote-debugging-port=9222，然后跑四个种子脚本
node .tmp/e2e-v013/seed-purchase.mjs && node .tmp/e2e-v013/seed-processing.mjs \
  && node .tmp/e2e-v013/seed-sales.mjs && node .tmp/e2e-v013/seed-trade.mjs
node .tmp/e2e-v013/confirm-one-settlement.mjs     # C 页要一张「已结算」的才有个头
node tools/ui-parity/audit-pages.mjs              # 列表：六页 × 22 项
node tools/ui-parity/audit-detail.mjs             # 详情：五页 × 8 块

# 3. 重拍详情图（<页> 可选 purchase|processing|sales|internal|settlement，第二个参数按状态挑行）
node .tmp/e2e-v013/shoot-detail-redo.mjs purchase 进行中
```

## 一份页面记录里都有什么

1. 页面 / 稿子（`design/v3.0/index.html` 的哪一段）/ 截图 / 机器验收结果；
2. **逐块自查表**：稿子的每个块 → 实现 → 一致 / 有意差异；
3. **量化对比**：`getComputedStyle` 的八项密度（标题、说明、表头字号与行高、行高、等宽字号、统计片高、横向溢出）；
4. **有意差异**：每条都写「为什么不是漏做」，能登记 waiver 的登记在 `tools/ui-parity/anchors.json`；
5. 验收：机器验收 / 测试数 / 实测过的交互。

---

# 照搬轮（2026-11-29 后）：一页一 PR

规矩从「参考稿子实现」改成「**直接照搬设计稿代码**」，8 道机器关判定（见 #444）。
只动列表骨架，详情面板不动。五页五个 PR，按顺序叠着等合：

| 序 | 页 | PR | base | 第 7 关 | 第 8 关 | 记录 |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | 采购单 A | #516 | `main` | 64 处（全 64 条是数据 / 行数） | 28.75% | `purchase.md` |
| 2 | 加工单 B | #533 | #516 分支 | 53 处 | — | `processing.md` |
| 3 | 销售单 E | #534 | #533 分支 | 60 处 | — | `sales.md` |
| 4 | 内部交易单 N | #535 | #534 分支 | 51 处 = 38 数据 + 7 页码 + 3 表头 + 2 合计 + 1 统计片 | 8.26% | `internal.md` |
| 5 | 结算单 C | #536 | #534 分支 | 53 处 = 40 数据 + 7 页码 + 3 表头 + 2 合计 + 1 提成按钮 | 17.46% | `settlement.md` |
| 6 | 利润报表 | 待开 PR | `main` | 待补跑（本机无 pg/服务） | 待补跑（棘轮基线需重设） | `profit-report.md` |

**第 7 关的数字要先拆开看**：`dom.mjs` L115 有 `if (diffs.length >= 12) return;`，
日志里的「12 处」其实是「至少 12」，整棵子树被剪掉。把上限临时改成 9999 跑一次再还原工具，
才拿到真实分布；拆完会发现绝大多数是「稿子演示几行 vs 库里几张」的数据错位，
**骨架一条都没错**（表头 `th.so`、页码条、合计三项是登记过的有意差异）。

**第 8 关（像素）判别力为零**：整页含左侧栏与顶栏，两个页面的导航内容本来就不同；
`.ph` / `.tools` / `.tf` 三块的实测高度两边一样。数字只用来发现「整块塌掉」这种事故。

合入顺序：`#516 → #533 → #534 →（#535 / #536 并行，各自改基到 main）`。
#530（演示库种子）合入后，第 7 关的数据错位才有条件真正收敛。

---

# 面板页（2026-12-02 起）

前五页都是列表页，四态在 `tbody` 上。**利润报表是第一张面板页**，四态走另一套：
`dynHTML()`（L1491）= `#dyn[data-state]` → `.st-block.st-filled`（正文）+ 三个并列
`.st-block.st-empty/.st-loading/.st-error`，靠 `[data-state] > .st-block{display:none}` 显隐。
以后工作台、权限、公司管理、API 集成这些面板页都照这个包。

面板页还有个共同点：**没有 `tableCard` 也要有表**时（比如报表的月度表），
表仍按 `tableCard()` 的结构写（`card.list-card` → `tw` → `table` → 三行 `st-tr` → `tf`），
只是它自己的 `data-state` 只看「有没有行」，页面的加载 / 错误交给外层 `.st-block`。

---

# 填表轮（2026-12-02 起，`ui/ListPage` 骨架）

`#546–#548` 合入 `apps/web/src/ui/`（`ListPage` / `DetailPage` / `FormModal` + 22 页填表说明书）
之后，口径又从「照稿子把 DOM 搬进页面」改成 **「页面 = 填 `ListPage` 的 props」**：

- `docs/ui/page-recipes.md` 是逐页真源（表头 / 状态片 / 右上按钮 / 页脚），改的是「填哪几格」；
- 第 3 关（`component-only`）因为 `ui/` 已落地而**转为硬拦**：页面里出现
  `card` / `btn` / `table` / `thead` / `chip` 等原语即红，旧的「照搬」写法不再合规；
- 第 6 关（`structure`）扫的是**页面源码里的字符串**，认不出组件内部的类名，于是
  「骨架替页面画的类名」会被算成缺口 —— 这是工具侧的已知盲区，别把类名抄回页面去骗它。

| 序 | 页 | PR | 骨架 | 第 3 关 | 第 6 关 | 第 7 关 | 记录 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | API 与集成（第 22 页） | #550 | `ListPage` + `FormModal` | 额度 7 → 实际 **0** | 缺口 12 → 7（全在 baseline） | **8 处**（全在骨架形状，见 D12） | `api-integration.md` |
| 2 | 操作日志（第 21 页） | #554 | `ListPage` | 额度 25 → 实际 **0** | 缺口 5 → 1（`field`，在 baseline；需 #553 的工具口径） | 待跑 | `audit-logs.md` |
| 3 | 主数据四页（商品 / 客户 / 供应商 / 加工厂） | #555 | `ListPage` + `beforeCard` / `children` 插槽 | 额度 37 → **21**（余量在内联表单与详情面板） | 四页缺口 2（`field` `tools`，在 baseline） | 待跑 | `masterdata.md` |
| 4 | 公司管理 | 本轮 | `ListPage` + `FormModal` | 额度 22 → 实际 **0** | 缺口 **0** | **28 处**（骨架 12 + 数据 11 + 入口/文案 5；见 `companies.md`）；像素 4.04%（记录 6.53%） | `companies.md` |
| 5 | 员工（第 16 页） | #558 | `ListPage` | 额度 13 → 实际 **0** | 缺口 **0** | **7 处**（工具条 5 + 卡片外套 1 + 说明段 1；卡内真实差异 39 处，见 `employees.md`）；像素 17.24%（记录 17.96%） | `employees.md` |

填表轮的分支是**一条链**：`#553`（工具口径）→ `#550` → `#554` → `#555` → 公司管理。
后一层把前一层当基线，每层只给 `ListPage` 加自己需要的那一个插槽
（`error` / `footerRight` / `beforeCard` + `children`），这样逐张合并时不至于在同一份组件里打架。

`#550` 复验（2026-12-03）把第 7 关第一次跑在了 `ListPage` 页面上：先补了 `cases.json`
该场景的 `appRoot`（原来连页面根 `div.wrap` 都找不到，等于没比），再跑出 8 处差异 ——
**全部是骨架与稿子的形状差**（少两层匿名 div、列表四态用了面板页的 `.st-block`），
要改是「骨架 v2」的事，登记在 `decisions.md` **D12**。同一次复验里发现 `Card` 缺
`list-card` 类（表头粘性 / 首末列内边距 / 字号都不生效），已在本 PR 修掉。

前五张单据页（A / B / E / N / C）与利润报表仍是手写骨架，待统一迁到 `ui/`：
迁移时**同时**下调 `tools/ui-parity/component-only.json` 的额度，并在 PR 里登记
第 6 关的「组件层缺口」（见 `api-integration.md`「第 6 关还缺的 7 个类名」）。

员工页顺手补了三个**组件缺口**（页面照稿子画不出来、不补就得自己拼类名）：
`Table` 右列补 `num`（稿子是 `class="r num "`，`num` = tabular-nums，缺了金额列会跳）、
`Status` 补 `cancel` 档（稿子停用是 `st cancel`；v3 样式表里没有这条规则，
渲染成默认灰与稿子一致）、`Select` 补 `ariaLabel`（工具条并排两个下拉，读屏与单测都要名字）。
三处都只加不改，对所有 `ListPage` 页生效，详见 `employees.md`。
