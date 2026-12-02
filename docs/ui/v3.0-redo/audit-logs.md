# 操作日志（`audit-logs`）

> 22 页 IA 第 21 页，也是**第二张改用 `ui/ListPage` 骨架填的页**（第一张是 `api-integration`）。
> 稿子 `design/v3.0/index.html` 的 `PG['audit-logs']`（L1796–1820）+ `tableCard()`（L1541）
> + `EMPTY['audit-logs']`（L1161）。

## 改前 / 改后

| | 改前 | 改后 |
| --- | --- | --- |
| 骨架 | 自写 `<section>` + `div.toolbar` + `div.card.list-card` + `table`（v0.13 与 v3.0 混着写） | `ui/ListPage`：页头 / 工具栏 / 表格 / 页脚 |
| 页头 | `.p-head` + eyebrow「平台 · 只追加审计」+ 右上「只追加」chip + 「敏感读」徽标 | 与稿子一致：标题 + 副说明，右上无按钮（`.acts` 空） |
| 工具栏 | 搜索 + 三档状态片（无条数）+ 6 档来源 seg + 右侧 note | 搜索 + 三档状态片（**首批且无更多时带条数**）+ 6 档来源 seg + 右侧 note |
| 表头 | 6 列（逐字已对） | 6 列不变，改由 `columns` 传 |
| 时间列 | `log.time.slice(0, 19).replace('T',' ')` —— **把 UTC 当本地时间画** | `formatAuditTime()` 转本地时区 `YYYY-MM-DD HH:mm:ss` |
| 来源列 | 纯文字 `.tag` | `Tag` 组件 + 图标（稿子就是 `ic('api-integration')` / `ic('workbench')`） |
| 结果列 | `span.st.ok` / `span.st.bad` 手写 | `Status`（`RESULT_KIND` 把 `success/fail` 映射到 `ok/bad`） |
| 空态 | 只有一种「还没有操作记录」 | 两种：筛空 → 「没有符合条件的记录」+「清除筛选」；真空 → 稿子 `EMPTY['audit-logs']` 两句 |
| 页脚 | 「当前筛选：…」+「当前返回 N 条」+ 三按钮页码条 | 「共 N 条 · 只追加不修改」（稿子 `tableCard(..., '只追加不修改')`）+ `BatchPager` |
| 四态 | `tbody` 三行 `st-tr` | 骨架的四个 `.st-block`（见「有意差异」1） |

## 8 关实测

| 关 | 命令 | 结果 |
| --- | --- | --- |
| 1 颜色 | `pnpm ui:colors` | ✓ 亮暗各 7 项（本页未动样式） |
| 2 逐字副本 | `pnpm ui:verbatim` | ✓ 523 条 |
| 3 不许自己拼零件 | `pnpm ui:component-only --files <本页>` | ✓ **新增 0 处**；`component-only.json` 里本页额度 **25 → 0** |
| 4 Tailwind 死色 | `pnpm ui:tailwind --files <本页>` | ✓ 无新增（改前有 `w-full min-w-[860px] text-left` 这类 Tailwind 类） |
| 5 文字锚点 | `pnpm ui:parity audit-logs` | ✓ PASS（标题 / 6 列表头 / 三档状态片 / 「全部来源·Web·API」均在） |
| 6 结构签名 | `pnpm ui:structure audit-logs` | ✗ **新增缺口 5：`chip` `chips` `grow` `seg` `tag`** —— 见下 |
| 7 结构序列 | `pnpm ui:dom --only audit-logs` | — 本机无 Postgres / `.env` / docker，跑不了 |
| 8 像素 | `pnpm ui:pixel --only audit-logs` | — 同上 |

### 第 6 关为什么红：这是工具侧的盲区，不是页面漏做

`structure.mjs` 的 `classesOf()` 只抽**页面源码里的字符串字面量**。这一页改用 `Chip` /
`ChipGroup` / `Seg` / `Tag` / `ListPage` 之后，`chip` `chips` `seg` `tag` `grow` 由
`apps/web/src/ui/**` 画出来，页面里自然没有这几个串 —— 第 3 关要求「页面不许写原语类名」，
第 6 关又要求「页面源码里要有结构类名」，两关在这一页正面冲突。

本页 `required` 12 项、`baseline` 只给了 `field` / `tools` 两格，所以红。

**实测对照**（探针 `.tmp/structure-probe.mjs`，按「顺 import 把 `ui/**` 的类名并进已有」算）：

| 口径 | 缺口 |
| --- | --- |
| 现状（只扫页面源码） | 7 = `chip` `chips` `field` `grow` `seg` `tag` `tools` → 新增 5 |
| 顺 import 解析 `ui/**` 后 | 1 = `field`（在 `baseline` 里）→ **PASS** |

所以这一页的 PR 与「改 `structure.mjs`」绑在一起：工具不改，本页只能靠上调
`structure.json` 的 baseline（棘轮上调）才能变绿，那是把校验关掉，不做。

## 顺手改了 `ui/page/ListPage.tsx`（向后兼容）

`pager` 只认页码模式（`page / pageCount`），而这一页是**游标分页**（`PageQuerySchema`
没有 `total`），翻页器只能是「上一批 / 下一批」（`components/ListPager.tsx` 的 `BatchPager`）。
骨架没有右侧插槽时，只能把翻页器塞进 `footerLeft`（`.tf` 左侧 `<span>` 里），两端对齐就废了。

加了 `footerRight?: ReactNode`（与 `pager` 二选一，`pager` 优先）。这是骨架的第二个洞
（第一个是 `#550` 的 `error`），都记在 D11 / D12 里。

## 有意差异

1. **四态走骨架的 `.st-block`**，不是稿子 `tableCard()` 的 `tbody` 三行 —— 与 `api-integration`
   同因（`#511` 的骨架对列表页统一这么画）。
2. **操作人列多一个 `shortId`**。稿子只有姓名，但我们的 `actorId` 是 uuid：同名员工
   （或 `platform:` / `system` 这类非员工主体）只显示类型名会分不清是谁干的。
3. **来源筛选给了 6 档**（全部 / Web / CLI / API / MCP / Job），稿子只有 3 档
   ——演示数据里只有 Web 与 API；契约 `AUDIT_SOURCES` 是 5 个值，少画等于筛不到
   CLI / MCP / Job 的记录。第 5 关只要求「全部来源 / Web / API」在，多的不影响。
4. **状态片条数按 D10 只在能算准时画**：`pageIndex === 0 && nextCursor === null && 未筛选`
   —— 游标分页拿不到总数，画「本批 50 条里的 40 条成功」会被读成全量。
5. **chip 上的 check / x 图标省略**。稿子是 `${ic('check')}成功<b>3</b>`，而 `Chip` 组件
   目前只收 `children` + `count`（不收 `icon`）。补 `Chip.icon` 要动 `ui/primitive`，
   和这一页无关，留给 `ui/` 的下一轮。
6. **「敏感读」徽标去掉**。改前右上角挂 `span.st.warn`「敏感读 · 查询本身会被记录」，
   稿子没有；而且稿子副说明那句「本页会实时记录你的操作」本来就是 D54② 要的提示。
   测试里把断言从 `敏感读` 改成 `本页会实时记录你的操作`。
7. **时间按本地时区显示**。改前直接把 UTC 串切了前 19 位当本地时间，东八区看会差 8 小时
   —— 审计场景下这是给错时间，不是版式差异。

## 数据口径

- **列表**：`GET /api/v1/audit-logs`（敏感读，查询本身也记一条审计）。契约只有游标分页，
  没有 `total`、没有 `q` / `result` / `source` 参数。
- **筛选全在客户端**（`filterAuditLogs()` 纯函数，单测覆盖）：所以筛选只作用于**当前这一批**；
  切筛选会把游标重置回第一批（`useEffect([keyword, result, source])`）。
- **条数**：页脚「共 N 条」是**当前筛选后的本批条数**；还有更早的批次时靠 `BatchPager`
  的「第 N 批」表达，不假装全量。
- **权限**：无 `audit.read` 时整页只出「没有查看权限」（不发请求，`enabled: canView`）。

## 测试

`apps/web/src/pages/audit`：**11 passed**（SSR 静态渲染 + 纯函数）。

- 首屏未取数：`data-state="loading"`，且不含数据行；
- 空列表：`data-state="empty"` + 稿子 `EMPTY['audit-logs']` 两句原文；
- 一行数据：动作 / 来源 `>Web<` / 结果 `>成功<` / `st ok`；
- 失败行：`>被拒绝<` + `st bad`；
- 页脚：`共 1 条 · 只追加不修改`；
- 游标：`aria-label="下一批"` 在无 `nextCursor` 时 `disabled`，有则可点；批次号「第 1 批」；
- D10：`nextCursor === null` 时状态片画 `<b>1</b>`，非首批不画；
- D54②：副说明含「本页会实时记录你的操作」；
- 无权限：出「没有查看权限」+ `audit.read`，不出数据行；
- `formatAuditTime()`：UTC → 本地格式，解析失败原样返回。

`apps/web/src/pages/companies/CompaniesPage.test.tsx` 里两条 #144 的老用例跟着改断言
（`还没有操作记录` → `还没有操作日志`；`敏感读` → 副说明原句）。
