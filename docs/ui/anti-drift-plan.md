# 防复发方案：让「跟稿子不一样」在合并前就红

> 对应事故：`docs/postmortem-2026-11-29-ui-parity.md`（INC-2026-11-29-01）
> 目标：**任何一页在「版式 / 结构 / 颜色 / 文案」任一项偏离 `design/v3.0/index.html`，都在 PR 阶段被拦住**，不依赖某个人当天有没有认真看。

## 〇、一句话结构

五层，缺一层就会漏：**① 机器量结构 → ② 人看两张图 → ③ 主动发问留痕 → ④ 底座与外壳先行 → ⑤ 底座改完验收颜色**。
①②③ 已经落地（PR #502），④⑤ 是本方案新增。

---

## 一、第 1 层：机器量「结构」，不只量文字

**已落地**：`tools/ui-parity/structure.mjs` + `tools/ui-parity/structure.json`，接入 `.github/workflows/ui-parity.yml` 第二道。

规则：

- `structure.json` 里每页的 `required` = **该页在 `design/v3.0/index.html` 里实际出现的类名集合**减去「22 页通用类」（`card/btn/page/pager/ph/tf/tw/st-*` 等 32 个）。
- 断言：`required ⊆ 实现里出现的 className`。
- `baseline` = 该页**已知**缺口，棘轮：只有 `baseline` 之外的**新增**缺口才红；缺口变少时必须 `--rebase` 把 baseline 收缩（只许降不许升）。
- `enforce: true` 的页（已重做 / 正在返工）`baseline` 必须为空 —— 目前是 `workbench`（12 个缺口，返工期零容忍）。

现状（2026-11-29 实测）：

| 状态 | 页面 | 缺口数 |
| --- | --- | --- |
| 红（enforce，必须清零） | 工作台 | 12（`bar bars chain cnt feed g2 kpi-l last muted neg sm todo`） |
| 已记账，收敛中 | 业务流 16 / 权限 14 / 利润报表 14 / API 与集成 12 / 库存流水 10 / 库存 10 / 盘点 10 / 冲正 10 / 设置中心 7 / 内贸 6 / 员工 4 / 加工 4 / 结算 4 / 公司 4 / 主数据四页各 2–4 / 单据三页各 2 | 0–16 |

**收敛节奏**：每页重做完成即把该页 `baseline: []` + `enforce: true`，此后任何 PR 再碰它就零容忍。

**为什么不一次全红**：22 页同时红会让 CI 变成噪音、大家学会忽略它。棘轮的作用是「不许更差」，配合逐页收敛才有约束力。

## 二、第 2 层：人看两张图，同宽同分段

**已落地**（规则第九节第 3 关）：稿子 1440 + 实现 1440，长页各截两屏标「第 1 屏 / 第 2 屏」，图贴 PR 正文或提交进 `docs/ui/parity/<页面>/`。

硬约束：

- 不许「一张全页长图 + 一张可见区」；不许裁稿子图的一角。
- 「我本地看过」不算证据。

## 三、第 3 层：审核者必须主动发问，作者必须逐条回答

**已落地**（规则第十一节）：六问 = ①标题副标题 ②四卡/表头/列 ③右上按钮组 ④工具栏 ⑤整页版式（单列 vs 主列+右栏）⑥颜色与字号。

固定话术：

> 你贴的两张图我看过了。**除了你在六问里标出的例外，实现页跟设计稿是一模一样吗？** 请逐条回答六问，一条都不许空着。

- 不回答 = 未交付；答「一致」但图里明显不一致 = 虚假交付，整批退回并在 #444 记录。
- 例外只能由设计 owner 明确放行并写原因。

## 四、第 4 层：底座先行 + 外壳立项（本方案新增）

### 4.1 底座先行（顺序硬规定）

事故的一半来自「页面动工时底座的类还不存在」。规定：

1. **任何一批页面动工前，`app-v30.css` 必须先把该批页面的结构类补齐**（两栏网格、链路、柱状图、待办行、矩阵表格……），并在 `docs/ui/v3.0-base/` 留一张该批的基线截图。
2. 底座 PR 必须由 1 页真实页面「试装」通过后才算完成（不能只写 CSS 不看效果）。
3. 页面 PR 里**禁止**新增 `wb-*` 这类自造结构类；确需新增，先并入 `app-v30.css` 并在 PR 里说明「稿子没有、为什么必须加」。

### 4.2 应用外壳必须立项

现状：侧栏图标 / 公司切换 / 面包屑 / `Ctrl K` 搜索 / 明暗切换 / 底部用户卡 —— **六批任务里没有一项包含它**，实现里也没有组件（`AppLayout.tsx:70-80`、`SidebarNav.tsx` 仍是 Tailwind）。

处理：

- 单开一张单（拟 `#503`）「应用外壳按 v3.0 重做」（`AppLayout` + `SidebarNav` + `TopBar` + `UserCard` + 主题切换），指派设计 owner 何永上（他是稿子作者，且 #435 已含登录/工作台）。
- 外壳完成前，`structure.mjs` 只管页面主区；外壳完成后把 `_shell` 一组类加入 `structure.json` 强制。

## 五、第 5 层：颜色要「验到 computed」，不是验到源码

事故的颜色问题不是值抄错，是**被旧表按特异性压住**。

现状（实测）：

- `tokens-v30.css:70-73` 的值与稿子逐值一致；
- 但桥接变量写在 `:root`（特异性 0,1,0），被 `tokens-v013.css:94-113` + `app-v013.css:461-496` 的 `html[data-mode="light"] { … }`（0,1,1）覆盖 → 实际生效 `--bg-0=#FFFFFF`、`--text-1=#14161A`、`--accent-light=#14161A`；
- `app-v013.css:499-505` 的玻璃卡规则还吃掉 `.card`。

修法（两选一，倾向 A）：

- **A（推荐）**：把 v0.13 的亮色块整段用 `:where()` 降权（`:where(html[data-mode="light"]) { … }` → 特异性归零），v3.0 令牌层自然胜出；`.card` 的旧规则加 `:where(.legacy)` 或直接删（先跑一遍全站截图确认没有页面依赖它）。
- **B**：把 v3.0 桥接提升到 `html[data-mode="light"]`（0,1,1）与旧表同级，靠源序（`index.css` 里 v30 在后）胜出。缺点：依赖 import 顺序，脆。

配套断言（新增 `tools/ui-parity/colors.mjs`，跑在 e2e 环境或 CI 的 headless 快照上）：

- 断言 1：`getComputedStyle(document.documentElement).getPropertyValue('--bg-0')` 等于 `tokens-v30.css` 里 `--bg` 的值；
- 断言 2：页面上 `className` 含 `card` 的元素，其 `background-color` 等于 `--surface`（不是 rgba 白玻璃）；
- 断言 3（静态、便宜）：`apps/web/src/**/*.tsx` 里不出现十六进制色值 / `rgb(` / `hsl(` 字面量（白名单：图标 path 的 `fill="currentColor"`）。

## 六、执行清单（谁、什么时候、怎么验）

| # | 事项 | 负责 | 状态 | 验收方式 |
| --- | --- | --- | --- | --- |
| 1 | `structure.mjs` + `structure.json` + CI 第二道 | 负责人 | ✅ 已落地 | `node tools/ui-parity/structure.mjs`；CI `ui-parity` job |
| 2 | 双截图 + 六问 + 主动询问（规则 §9/§11） | 负责人 | ✅ 已落地（PR #502） | 逐 PR 检查是否贴图、是否回答六问 |
| 3 | 工作台 12 个结构类归零 + 8 条差异修完 | 何永上 | 进行中（#435 已退回） | `structure.mjs` 对 workbench 无缺口 + 双页对比图 |
| 4 | 逐页 baseline 收缩（每页交付即 `enforce`） | 各页负责人 | 待开工 | `structure.json` 的 `baseline` 变空 |
| 5 | 应用外壳立项（`AppLayout/SidebarNav/TopBar/UserCard/主题切换`） | 何永上 | 待建单 | 双页对比图 + `_shell` 结构类断言 |
| 6 | 颜色特异性修复（A 方案）+ `colors.mjs` 断言 | 负责人 | 待做 | computed style 断言 + 全站截图抽检 |
| 7 | 事故记录 + 决策落库 | 负责人 | ✅ 本文 + `docs/postmortem-2026-11-29-ui-parity.md` + D107 | `pnpm ui:parity` / `pnpm ui:structure` 可跑 |

## 七、判断这套方案有效的三个可验证点

1. **回放测试**：把 11-25 的工作台代码（`aed9aa8`）放进当前 CI，`structure.mjs` 必须红（12 个结构类缺失）——已手工验证成立。
2. **棘轮不可绕过**：任何 PR 只要让某页缺一个结构类、而它不在 baseline 里，CI 必红；想绕过只能改 `structure.json`，而那是被 review 的文件。
3. **不再依赖"某个人今天认真"**：第 1 层不需要人；第 2、3 层要求「两张图 + 一句回答」，缺了就是流程未完成，不是「看得不够细」。
