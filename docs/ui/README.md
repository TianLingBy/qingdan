# UI 组件库使用守则（v3.0 · #510）

> 唯一来源：`design/v3.0/index.html`。组件清单见 [`component-catalog.md`](./component-catalog.md)。
> 机器强制：`name` 是 `component-only.mjs`（页面/外壳禁写原语类名）。

## 1. 只准从 `ui/` 拿组件

```tsx
// ✅
import { Button, PageHeader, Table, Status } from '../../ui';

// ❌ 页面里自己拼（component-only 关会红）
<div className="card"><table className="data-table">…</table></div>
```

- 组件源码在 `apps/web/src/ui/`，统一由 `ui/index.ts` 导出。
- **pages/ 与 layouts/** 里不许出现设计稿原语类名：`card / card-h / btn / chip / chips / st / tag / kpi / kpi-l / kpi-v / kpi-m / kpis / seg / search / kbd / ch / fm / field / ipt / sel / modal / tw / thead / tbody / r-row / tf / pager / st-block / st-empty / st-error / st-loading / st-filled / sk / ph / acts / sb / sb-head / sb-foot / brand / nav / crumb / ava` 等（完整清单：`node tools/ui-parity/component-only.mjs --list`）。
- 需要新零件时，**在 `ui/` 里加组件**，不要在页面里写类名。

## 2. 配色只用语义变量

| 用途 | 变量 |
|---|---|
| 页面底 / 卡片底 / 次级底 | `--bg` / `--surface` / `--surface-2` |
| 分隔线 | `--line` / `--line-2` |
| 文字 | `--ink` / `--ink-2` / `--ink-3` |
| 主色 | `--accent` |
| 状态 | `--now`（进行中）/ `--transit`（在途）/ `--ok`（完成）/ `--warn`（待处理）/ `--bad`（异常） |

- **禁止**写十六进制色值（`#dc4a26`）、禁止 Tailwind 调色板类（`text-slate-900` / `bg-white`…）。
- 状态一律用 `<Status kind="now|transit|ok|warn|bad">`，不要自己给 `.st` 加颜色。

## 3. 间距与尺寸

- 卡片圆角 `--r`(12px)、表格行高 `--row`(50px)、侧栏 `--sb`(248px)、根字号 `--fs`(14px)。
- 间距沿用稿子字面值：页面 `24px 28px 40px`、卡片 `16px 20px`、卡片间距 `16px`。
- **不新增 `--sp-*` 之类的自定义变量**（稿子没有）。

## 4. 行内样式

- **禁止** `style={{ color: …, background: …, fontSize: … }}`。
- 允许的只有 **CSS 变量透传**：`style={{ '--c': 'var(--ok)' }}`、`style={{ '--i': 0 }}`、`style={{ '--h': '72%' }}`（稿子自己就这么用）。
- 布局性的一次性样式（`marginTop` 等）只允许在 `ui/` 组件内部或 `src/ui-kit/` 演示页；`pages/` 与 `layouts/` 里出现即视为违规。

## 5. 权限

- 传 `need: 'purchase.export'` 给组件，组件自己判 `allows()`：
  - 无权限 → `disabled` + `title="需要 purchase.export 权限"`（**不隐藏**）；
  - 整块无权限 → 该块**不渲染**（不是置灰、不是占位）。
- 代码里**不写角色判断**（没有 `if (role === 'finance')`）。

## 6. 四态

- 用 `<StateBlock state={…} filled={…} empty={…} loading={…} error={…}>`；
- 四个分支**常驻 DOM**，切状态只改 `data-state`，**不在 JS 里条件渲染**。

## 7. 文案

- 表头、按钮、空态文案**逐字照稿子**，`tools/ui-parity/anchors.json` 会机器比对。
- 禁止英文状态词（`in_transit`）、内部 operationId（`platform.audit.read`）、短 id 尾巴（`…000002`）。

## 8. 组件速查

| 你要做 | 用什么 |
|---|---|
| 页面标题 + 右上按钮 | `<PageHeader title subtitle actions />` |
| 卡片 | `<Card><CardHeader title hint />…</Card>` |
| 表格 | `<Table columns rows rowKey onRowClick state />` |
| 页脚统计 + 分页 | `<TableFooter left right={<Pager … />} />` |
| 状态片 | `<ChipGroup><Chip on count={n}>进行中</Chip></ChipGroup>` |
| 状态徽标 | `<Status kind="now">进行中</Status>` |
| 主/次按钮 | `<Button variant="pri|default|sm" icon>` |
| 搜索框 | `<Search placeholder value onChange kbd="Ctrl K" />` |
| 分段控件 | `<Seg options value onChange />` |
| 表单 | `<FormGrid><Field label required><Input /></Field></FormGrid>` |
| 四态 | `<StateBlock state filled empty loading error />` |
| KPI 四卡 | `<KpiRow><KpiCard label tag value unit hint /></KpiRow>` |
| 柱状图 | `<Bars data maxAbs />` |
| 主业务链路 | `<Chain nodes />` |
| 待办行 | `<TodoRow title hint action />` |
| 动态列表 | `<Feed items />` |
| 提示 | `<Toast>` / `<Toasts>` / `useToasts()` |

## 9. 改组件前先看

1. `design/v3.0/index.html` 对应类名的 CSS（`app-v30.css` 是逐字副本，`verbatim.mjs` 锁死）；
2. `docs/ui/component-catalog.md` 的该组件小节（稿子行号、props、视觉规格、变体、用错示例）；
3. 改完跑：`tsc --noEmit` + `vitest run src/ui` + `node tools/ui-parity/{verbatim,colors,tailwind-colors,component-only}.mjs`。
