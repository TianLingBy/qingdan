# UI 平权防线 v2（2026-11-29 定稿草案）

> 目的只有一句话：**同一份设计稿，5 个人分别实现，结果必须一样。**
> 本文是「机制」而不是「倡议」。每条都写明拦截点、执行者、失败时长什么样；写不成断言的条款一律进「已拒绝」清单。

事故背景见 [`docs/postmortem-2026-11-29-ui-parity.md`](../postmortem-2026-11-29-ui-parity.md)（INC-2026-11-29-01）。上一版规则见 [`frontend-change-rules.md`](./frontend-change-rules.md)。

---

## 0. 两条铁律（先于一切工具）

1. **设计稿是唯一真源。** `design/v3.0/index.html` 一行不改；要改先开 issue 说明理由，改完同步 `apps/web/src/styles/app-v30.css`（逐字复制，PR #509）。
2. **规范必须是可断言的。** 断言数据一律存 JSON（`anchors.json` / `structure.json` / `tailwind-colors.json` / 拟加 `cases.json` / `dom.json`），Markdown 只解释「为什么允许这个例外」。写不进 JSON 的话术（「注意留白」「保持统一」）= 没写。

---

## 1. 十二道拦截（按执行顺序）

| # | 关卡 | 拦什么 | 实现 | 谁维护 | 红时长什么样 |
| --- | --- | --- | --- | --- | --- |
| 1 | 令牌 `ui:colors` | 颜色来源不唯一、亮暗两套错位 | `tools/ui-parity/colors.mjs` 按 `index.css` 的 `@import` 顺序 + 特异性求最终值，与稿子逐值比 | 工具维护者 | `✗ [dark] --ink = #17160f，期望 #f1efe8` |
| 2 | 逐字副本 | 有人手改样式数值 | `app-v30.css` 与稿子 `<style>` 做 diff（拟加 `ui:verbatim`） | 工具维护者 | `app-v30.css 与 design/v3.0/index.html 的 <style> 有 3 行不同` |
| 3 | 组件 `ui:component-only` | 页面自己拼 HTML、透传 className、写 `style=` | AST 扫 `apps/web/src/pages/**`：只准 import `@/ui`；禁设计稿原语类名、禁行内样式 | 工具维护者 | `pages/purchase/PurchaseOrdersPage.tsx:210 使用了原语类名 "card"，请改用 <Card>` |
| 4 | 死色 `ui:tailwind` | Tailwind 硬编码颜色（暗色看不见字的根因） | `tailwind-colors.mjs`，外壳与已验收页 enforce=0，其余棘轮 | 工具维护者 | `AppLayout.tsx 命中 27 处 Tailwind 死色（额度 0）` |
| 5 | 文字 `ui:parity` | 表头缺列、筛选项少、按钮文案不对 | `check.mjs` + `anchors.json`（22 页逐字实测） | 工具维护者 | `FAIL 采购单 缺 2 项：负责人、日期` |
| 6 | 类名集合 `ui:structure` | 整块结构缺失/自造 | `structure.mjs`，只扫声明范围（`ui/` 组件内部 + 页面外层容器），棘轮只许降 | 工具维护者 | `FAIL workbench 缺 12 个结构类：g2 bars chain …` |
| 7 | **DOM 序列 `ui:dom`（新）** | 块顺序错、多一块、少一块、嵌套错 | `dom.mjs` + `cases.json`：从**原型**导出块序列，实现页同法导出，容差 0 | 工具维护者 | `FAIL dom purchase-light-empty /roots/0/table/thead/tr/th[3] 期望「金额」实际 MISSING` |
| 8 | **像素 `ui:pixel`（新）** | 间距/字号/对齐/圆角等肉眼可见差 | `pixel.mjs`：固定镜像 + 固定字体 + fixture + 遮罩 + 阈值 | 工具维护者 | `FAIL pixel stocktakes-light 差异 0.42%（阈值 0.1%），见 reports/…/diff.png` |
| 9 | 护栏自检 | 断言器本身被写松 | 每关自带「故意破坏」用例（删列/换色/换顺序必须红），否则该关算失败 | 工具维护者 | `dom.mjs 自检失败：删掉金额列后仍通过` |
| 10 | 人工关 | 前 9 关都绕过的情况 | 双截图（稿子/实现）+ 六问逐条回答 + 何永上首审 + 我终验 | 何永上 + 我 | PR 缺图或缺六问 → 直接打回，评论模板见 `frontend-change-rules.md` §11 |
| 11 | 例外治理 | 作者自己 `--rebase` 把错误写成基线 | 基线只能由工具维护者刷新；刷新需在 PR 里写「谁/为什么/改了哪几行」，并留下 `--rebase` 审计输出 | 我 | `structure.json 的 baseline 被改动但 PR 无审计说明` |
| 12 | CI 触发范围 | 只改外壳/组件时关卡不跑 | `ui-parity.yml` 触发条件改为 `apps/web/src/**` ∪ `design/v3.0/**` ∪ `tools/ui-parity/**` ∪ 根配置任一变动即全跑 | 我 | 改 `layouts/AppLayout.tsx` 但 `ui-parity` job 被跳过 |

---

## 2. `ui:dom` 规格（新）

**为什么需要它**：`anchors` 只认文字，`structure` 只认「类名集合存在与否」；两者都看不出「表格上面多了一行筛选摘要」「两栏变单列」「按钮组放到了标题左边」。这三类正是本轮事故的主体。

**`tools/ui-parity/cases.json`**（顶层数组，每项必填，未知字段拒绝）：

```jsonc
{
  "id": "purchase-light-empty",
  "route": "/purchase-orders",
  "refHash": "#purchase-orders",
  "theme": "light",
  "state": "empty",
  "scopes": ["purchase.read", "purchase.export", "view_price"],
  "fixture": "fixtures/purchase-empty.json",
  "roots": [{ "ref": "#app .page", "app": "main.page" }],
  "ready": { "ref": ".page .tf", "app": "main.page .tf" },
  "regions": [{ "ref": ".ph", "app": "main.page .ph" }],
  "masks": [],
  "exceptions": []
}
```

**算法**（`dom.mjs`）：

```js
validateCases();                                   // schema + 场景覆盖（缺状态直接失败）
for (const c of cases) {
  const { refCtx, appCtx } = await openIsolated(c); // 两个独立浏览器上下文，避免串味
  await installFixtures(appCtx, c);                 // 接口 mock，未知请求失败
  await prepare(refCtx, c); await prepare(appCtx, c);   // 主题、权限、筛选、四态
  await waitReady(refCtx, c); await waitReady(appCtx, c); // 就绪选择器 + fonts.ready
  const expected = await serialize(refCtx, c.roots);
  const actual   = await serialize(appCtx, c.roots);
  const diff     = compare(expected, actual);       // 容差 0
  assertExceptionsFresh(c);                          // 过期/未命中的 exception 也算失败
  report(c, stripApproved(diff, c));
}
```

**`serialize` 的结构签名**：`[tag, sortedClassList, ariaRole, hidden, disabled, children[]]`；文本作为叶子值单独比（普通文本压空白，`pre` 保留）。不丢 wrapper 节点、不折叠 `div`。

**归一化**：注释丢弃；class 排序；动态 id 按「出现顺序」重编号；SVG 只比 `viewBox` 与图标名映射。

**失败输出**（≤10 行，指到具体节点）：

```text
FAIL dom purchase-light-empty
path  /roots/0/table/thead/tr/th[3]
expected {"text":"金额"}
actual   MISSING
artifact reports/purchase-light-empty/dom.json
```

**允许的例外**：只能写在 `cases.json` 的 `exceptions` 里，字段 `{path, expected, actual, owner, expires, reason}`；到期即失败。

---

## 3. `ui:pixel` 规格（新）

**基线来源**：只从**原型**生成（`design/v3.0/index.html`）。应用截图永不生成基线 —— 否则「循环验收」，错误会被永久合法化。

```
tools/ui-parity/
├─ pixel.mjs
├─ fixtures/<name>.json          # 接口 mock：method + URL + body 匹配，未知请求失败
├─ baselines/<case-id>/{page,region-N}.png
└─ reports/<case-id>/{reference,actual,diff}.png + report.json
```

**运行**：`node tools/ui-parity/pixel.mjs`；噪声标定 `node tools/ui-parity/pixel.mjs --noise 20`（跑 20 次，报告噪声区间，**不得**自动放宽阈值）。

**固定条件**：Linux Chromium 固定镜像 digest + 版本；字体文件固定并校验哈希（两端同一字体）；`1440×1000`、DPR=1、`zh-CN`、`Asia/Shanghai`；冻结 `Date`（保留定时器）；固定随机种子；`animations:'disabled'`、`caret:'hide'`、鼠标移出；本地图片，禁外网与 ServiceWorker；固定 `scrollbar-gutter` 与滚动位置。

**阈值起点**：`threshold: 0.1`、`maxDiffPixelRatio: 0.001`。**关键区域（按钮、状态片、表头、KPI）单独裁图，阈值更严**——整页 0.001 在 1440×1000 上仍允许约 1440 像素差，足够让一个小按钮消失。

**实测噪声（2026-11-29，本机 Chrome 1440×1000 DPR=1，连拍 3 次）**：`stocktakes-light` 0.058%、`purchase-orders-light` 0%、`workbench-light` 0%、`stocktakes-dark` 0%。抖动来自页面里的微小动效，0.1% 阈值只留 2 倍余量——所以凡是噪声 >0.03% 的页面，必须给动效区域加 `data-ui-mask`，而不是抬高阈值。

**遮罩**：只允许 `[data-ui-mask="名字"]` 且两端数量、尺寸一致；DOM 仍照常比较（遮罩只为遮动态内容，不为遮错误）。

**CI**：`node tools/ui-parity/pixel.mjs`，失败上传三图；`reports/` 作为 artifact。

### 3.1 口径修订（2026-11-30，灌完演示数据之后）

拿真库跑完 22 页才发现：**统一阈值 0.1% 在这条产品线上不可达**——稿子吃的是内存假数据（10 张单、写死的单号与日期），真库单号由 D16 生成、日期是当下，光「数据不一样」就能贡献 20 个百分点，阈值再严也只是在量数据差。

于是改成两条：

1. **遮数据区**：`pixel.mjs` 默认在两端都 `visibility:hidden` 掉 `tbody`、`tfoot`、`.chips`、`.pager`、`.cnt`、`.list-card .r`（场景可用 `masks` 字段覆盖）。遮掉的是**会随数据变化的区域**，结构与区块顺序交给 `ui:dom` 硬拦，所以不会放过结构错误。
2. **棘轮**：差异率记在 `tools/ui-parity/pixel-ratios.json`，**只许降**（允许 +0.5 个百分点抖动）。页面变难看会红，改好会自动收紧；等外壳与 22 页都照搬完，再把 `--ratio` 收紧到目标值。

首轮记录（遮罩后，2026-11-30）：companies 6.5%、processing-orders 9.1%、customers 10.6%、suppliers 10.4%、stocktakes-dark 3.1%、workbench-dark 8.6%、purchase-orders 22.7%、profit-report 60.3%、settings 40.1%、permissions 33.0%。

灌数据的脚本在 `tools/demo-seed/seed.mjs`（走 HTTP API，不进冻结区），用法见同目录 `README.md`。

---

## 4. 已拒绝的路线（记录原因，避免反复讨论）

| 提法 | 为什么不做 |
| --- | --- |
| 只写设计规范文档（不落断言） | 已有 4 份文档（`设计说明.md`、`四态与组件对照-给repo.md`、`frontend-change-rules.md`、`v3.0-copy-index.md`）都在，22 页照样偏离；文档不参与构建 |
| 直接整段复制稿子的模板字符串 | 稿子数据是内存数组 `ORD`/`INV`、事件走 `data-*` 委托，整段塞进 React 等于在 React 里跑原生 DOM 脚本，状态与缓存全失控（见 `docs/kb/07-踩坑与设计决策.md`） |
| 所有页面强套一个万能骨架 | 工作台、权限矩阵、业务流程图结构差异过大，强套会产生十几个布尔开关，比手写更糟 |
| 全组合权限矩阵截图 | 25 域 × 11 动作的组合是指数级；只列「明确场景」，覆盖每个权限的允许/拒绝两支，清单漏项即失败 |
| 靠提高阈值消解字体差异 | 会连同真实错误一起吃下去；字体差异靠固定镜像 + 固定字体文件解决 |

---

## 5. 三周落地节奏（5 人 × 每天约 2 小时 ≈ 150 人时）

**第 1 周**
- 工具维护者（我）：`ui:dom`、`ui:pixel`、`ui:component-only` 三关 + CI 触发范围 + 修 `colors.mjs`（已完成）；每关配「故意破坏」自检用例。
- 何永上：`layout-spec.md` 先交第 2 节（22 页块顺序）与第 6 节（文案表）；`ui/primitive` 六个基础件（Button/Chip/Status/Card/PageHeader/Table）。
- 其余三人：把手上返工单改成「等组件」状态，先把**自有页面的块顺序清单**写出来（半天），供 `cases.json` 用。

**第 2 周**
- 何永上：`ListPage` + 采购单样板迁移（一页做透）。
- 三人：按 `ListPage` 迁移各自页面，一页一 PR。
- 我：跑三关 + 人工终验；`cases.json` 从 6 个场景扩到 22 页 × 亮暗 × 主要四态。

**第 3 周**
- 特殊页（工作台、权限矩阵、业务流）+ 全量回归 + 冻结；预留 30 人时给意外。
- 收口后打 tag，`docs/decisions.md` 记 D108。

---

## 6. 现在就能做、不依赖任何人的部分

- [x] `colors.mjs` 修好导入顺序断言（v0.13 不得回到导入链）+ `tokens-v30.css` 暗色块改 `html[data-mode="dark"]`
- [ ] `ui:component-only`（AST）
- [ ] `ui:dom` + `cases.json` 首批 6 个场景
- [ ] `ui:pixel` + 噪声标定
- [ ] `ui:verbatim`（`app-v30.css` 与稿子 `<style>` 逐字 diff）
- [ ] CI 触发范围修正
