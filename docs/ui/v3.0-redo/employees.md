# 员工（`/employees`）

> 组织组的第二张填表页，**第五张改用 `ui/ListPage` 骨架的页**（前四张：`api-integration`、
> `audit-logs`、主数据四页、`companies`）。
> 稿子：`design/v3.0/index.html` 的 `PG.employees`（L1772）—— 只有 `head()` 与 `tableCard()`，
> **没有 `tools()`**（无搜索框、无状态片），也没有右上按钮。
> 指令集：`docs/ui/page-recipes.md`「员工」段（表头六列逐字、右上「新建员工」、页脚共 N 条）。

## 改前 / 改后

| | 改前 | 改后 |
| --- | --- | --- |
| 骨架 | 自写 `<section className="page-body">` + `.p-head` + `div.card.list-card` + `<table className="w-full min-w-[860px]">` | `ui/ListPage`：页头 / 工具条 / 表格 / 页脚 |
| 页头 | `.p-head` 手写 eyebrow + h1 + `.sub` | `PageHeader`（稿子 `.ph > h1 + p`，没有 eyebrow 这一行） |
| h1 字号 | **13px**（见下「一个真回归」） | 稿子 `.ph h1` 的 26px |
| 工具栏 | `.toolbar` + `.seg` + `.sel` + `.search` 手拼四件套 | `Search` / `Seg` / `Select` 三个组件（顺序按骨架：搜索在左，分段与下拉在右） |
| 表格 | 手写 `<thead>/<tbody>` + 三行 `st-tr` 状态行 + 自己拼 `data-state` | `Table` + `columns`；四态交给 `StateBlock` |
| 状态列 | `st ok` / `st idle` | `st ok` / `st cancel`（稿子原样，见下） |
| 操作列 | `button.btn.btn-s` 手写 | `Button variant="sm" icon="shield"` |
| 页脚 | `共 N 人` 一句 | `共 N 人 · 手机号为服务端脱敏值（D15），可见范围由服务端判定` |
| 页尾说明 | 5 行 `.detail-why` 长段落（稿子没有这一块） | 并发进页脚，页尾不再多一个段落 |
| 筛选逻辑 | 页内 `useMemo` 内联 | 抽成纯函数 `filterEmployees()`，单测直接打 |

## 一个真回归：h1 掉到 13px

改前这一页的骨架类名是 v0.13 的 `.page-body` / `.p-head` / `.sub`。`#488` 把
`app-v013.css` 从构建链里摘掉之后（`index.css` 只 import `app-v30.css`），这几个类
**在构建产物里已经不存在** —— 于是页头整块退回浏览器默认样式：h1 掉到 13px、
页面没有上内边距、工具栏搜索框被挤到下一行。`employees-before.png` 是那一刻的样子。

这不是「版式不够像稿子」，是**样式表里没有这条规则**。换 `ui/ListPage` 之后页头由
`PageHeader` 画 `.ph`，字号与间距回到稿子的值。

## 与稿子的四处差异（都要留档）

1. **保留工具条**。稿子的 `PG.employees` 没有 `tools()`，也就是设计稿这一页**没有搜索 / 状态 /
   公司**三件套。但这三个筛选是这一页既有的真功能（全为本地过滤，`fetchEmployees()` 固定
   `limit:100`），删掉是功能回退，不是对齐。骨架里搜索在左、分段与下拉在右，与稿子其他
   列表页（`.tools` 的排法）一致。第 7 关把这一整块算 4 处差异，见下。
2. **操作列是「权限」不是「停用 / 恢复」**。稿子写的是 `data-act="emp"`：
   `DELETE /employees/{id}`（停用要原因 + `If-Match`）与恢复。这两个端点在冻结契约里，
   但前端 API 层**没有接线**（D52.1 / D54⑥ 把停用列为危险动作），画成可点就是假按钮。
   这页只放真入口：个人权限覆盖面板（`PATCH /employees/{id}/permissions`，D50）。
   —— 稿子对「本人」那行画 `<span class="muted">当前账号</span>`，我们也画不出，
   因为操作列不是停用按钮；本人那行标的是「老板」标签（见第 4 条）。
3. **页脚单位是「人」**。`tableCard()` 是通用「共 N 条」，这页数的是人；改前就是「共 N 人」，
   沿用它，不为了对齐模板把中文改别扭。
4. **姓名列多一枚「老板」标签**。老板档案除本人外不可读（契约 `EmployeeSchema`），
   于是非老板看到的列表里老板那一行可能压根不出现；自己那行标出来，免得对着
   「只有一行 / 少一行」的列表发懵。稿子的 `d.name === R().name` 分支本来是画在操作列的，
   这里挪到姓名列。

## 顺手补的两处组件缺口

两处都是「稿子这么画、组件画不出」，不改就是页面自己拼类名（第 3 关硬拦），所以往
`apps/web/src/ui/` 里补，补法只加不加：

1. **`Table` 右对齐单元格补 `num`**。稿子 `tableCard()` 的右列是
   `<td class="r num ">`：`r` 右对齐、`num` 是 `font-variant-numeric: tabular-nums`。
   `ui/Table` 之前只输出 `r` —— 数字不等宽，金额 / 数量列每行宽度不一，看着像没对齐。
   这一改对**所有**用 `ListPage` 的页生效（只会让第 7 关的「缺 class」变少）。
2. **`Status` 加 `cancel` 档**。稿子停用画的是 `<span class="st cancel">停用</span>`。
   v3 样式表里**没有** `.st.cancel` 规则（`app-v013.css` 有，但那个文件已不在构建链里），
   所以这个类实际渲染成默认灰 —— 与稿子在浏览器里的样子一致。这里按稿子原样输出类名，
   不自己改成 `bad`（红）：「停用」是正常业务状态，不是错误。

## 8 关实测

| 关 | 命令 | 结果 |
| --- | --- | --- |
| 1 颜色 | `pnpm ui:colors` | ✓ 亮暗各 7 项 |
| 2 逐字副本 | `pnpm ui:verbatim` | ✓ 523 条 |
| 3 不许自己拼零件 | `pnpm ui:component-only --files EmployeesPage.tsx` | ✓ **新增 0 处**；`component-only.json` 本页额度 **13 → 0** |
| 4 Tailwind 死色 | `pnpm ui:tailwind --files EmployeesPage.tsx` | ✓ 无新增 |
| 5 文字锚点 | `pnpm ui:parity employees` | ✓ PASS（标题 + 表头六列逐字） |
| 6 结构签名 | `pnpm ui:structure EmployeesPage.tsx` | ✓ PASS，**缺口 0** |
| 7 结构序列 | `pnpm ui:dom --only employees` | **5 处**（工具条 4 + 卡片外套 1；真实形状差见下） |
| 8 像素 | `pnpm ui:pixel --only employees` | ✓ **17.277%**（棘轮记录 17.959%，只许降） |

第 3 关的 13 处额度是这么消掉的：`card` / `tools` / `seg` / `search` / `sel` / `tw` /
`thead` / `tbody` / `r-row` / `st` / `btn` / `sm` / `mono` —— 现在分别由
`ListPage` / `Search` / `Seg` / `Select` / `Table` / `Status` / `Button` 画。

### 第 7 关：5 处，和被它挡住的 39 处

先修了一处**场景配置**：`cases.json` 里 `employees-light` 的 `appRoot` 是
`main .page, main > section`，换骨架后根节点是 `main > div.wrap` —— 与 `#550`（api-integration）、
`#557`（companies）同因。补成 `main .page, main > section, main > .wrap`。
**这是改 `tools/ui-parity/cases.json`，按 #444 的规矩知会负责人**（不改的话这页等于没被第 7 关看过）。

补上之后报 **5 处**：

| 类别 | 处数 | 说明 |
| --- | --- | --- |
| 本页多出来的工具条 | 4 | 稿子没有 `tools()`：多的 `label`（搜索）、`.grow`、`.seg`、`select` |
| 卡片外面少一层 `#tbl` | 1 | 稿子 `tableCard()` 外套 `<div id="tbl">`；`ui/ListPage` 直接 `div.wrap > Card`。这一处一旦不匹配，**卡内整棵子树就不再往下比** |

所以 5 这个数**不代表形状对上了**。把工具条临时摘掉（只留 `head()` + `tableCard()` 的对应物）
再跑一次，才看到卡内真实的 **39 处**：

| 类别 | 处数 | 说明 |
| --- | --- | --- |
| 骨架形状（D12） | 12 | 卡片外套层级 1；4 行缺 `r-row`（`Table` 只在 `onRowClick` 时挂）；稿子的三行 `st-empty/st-loading/st-error` 在 `tbody` 里、我们的在卡片级（缺 3 / 多 3）；稿子页脚有分页器、我们无（1） |
| 数据 | 18 | 稿子演示 9 行（工号 `E-26xx`、姓名王倩/张伟/李明/陈浩、星辰商贸总公司…），库里 4 行（`0000xx`、赵刚/王芳/李强/张明、演示公司/二公司），状态也差一行（稿子那行「在职」、库里是「停用」） |
| 操作列 | 7 | 稿子 `停用` 是 `btn.sm.danger`（本人行是 `span`），我们是 `btn.sm`「权限」 |
| 本页多加 | 1 | 姓名列的「老板」标签 |
| 页脚文案 | 1 | 稿子「共 N 条」；本页「共 N 人 · D15 说明」 |

**没有一处是列错位、表头错字或行串行**。12 处形状差全部落在 `decisions.md` **D12**
（骨架 v2 的三个选项）与 `Table.r-row` 是否无条件挂载这两件事上，等负责人拍板后统一改骨架，
不在页面里各自补 wrapper 去骗工具。

第 8 关 17.28% 高于公司页的 3.99%，原因是稿子这一页演示 9 行、库里 4 行，
行高与内容差异全落在像素上；外壳（左侧栏 / 顶栏）两边内容本来就不同，
这个数的判别力仍然只有「整块塌掉」这一档。

## 测试

`apps/web/src/pages/employees/EmployeesPage.test.tsx`：**11 passed**（SSR 静态渲染 + 纯函数）。

- 六列表头逐字（工号 / 姓名 / 手机号 / 公司 · 岗位 / 状态 / 操作）+ 页脚人数；
- 状态片：在职 `st ok`、停用 `st cancel`，且**不出现** `st bad`；
- 「公司 · 岗位」多段用「、」连接，没绑定画「—」；
- 老板标签只挂在自己那行；
- 空列表：稿子 `EMPTY.employees` 两句原话（「还没有员工」「员工建档后按岗位分配权限，停用即断权。」）；
- 首屏未取数：`data-state="loading"` 且无数据行；
- 无 `employee.read`：不画空表，直接给权限提示；
- 无 `employee.update`：「权限」置灰 + `title` 写明缺哪个权限点；
- `filterEmployees()`：老板档案可见性（me 未到先不过滤）、状态 / 公司筛选、关键词命中
  姓名 / 工号 / 手机号、大小写与首尾空白。

## 遗留

- **权限覆盖抽屉仍是 Tailwind 手写**（`PermissionOverridePanel.tsx`，独立文件、不在本页额度里）。
  它在 1440 宽下会压住顶栏、表格右侧被截，是既有问题，属于「详情面板」那一轮（`#432` 面板批次）
  的范围，本 PR 不动。
- **停用 / 恢复 / 新建员工**三个动作等前端 API 层接线（`DELETE` 要原因 + If-Match，
  `POST` 要 `employee.create`），接线是单独一张单。
- 第 7 关的 39 处要等 D12 拍板后由骨架统一收敛；`audit-logs` 的 `cases.json` 同样缺
  `main > .wrap`（第 7 关一直「待跑」），建议下一张工具单一起补。
