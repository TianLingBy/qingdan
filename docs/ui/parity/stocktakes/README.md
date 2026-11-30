# 盘点页 v3.0 对照记录

## 范围

- 页面：`/stocktakes`
- 设计基准：`design/v3.0/index.html` 的 `PG.stocktakes`
- 本页专属外壳：`/inventory`、`/inventory-flows`、`/stocktakes` 使用 v3.0 外壳；
  其他页面继续使用原 `AppLayout`

## 截图

截图均为 1440×1000、老板身份、亮/暗两套：

| 主题 | 设计稿 | 当前实现 |
| --- | --- | --- |
| 亮色 | `design-light.png` | `actual-light.png` |
| 暗色 | `design-dark.png` | `actual-dark.png` |

## 六问

1. **标题与副标题**：一致。标题为「盘点」，说明逐字保留盘盈/盘亏端点、D47、D67 与驳回原因要求。
2. **表头 / 列**：一致。8 列依次为「盘点单 / 类型 / 公司 / 商品 / 差异 / 状态 / 说明 / 操作」。
3. **右上按钮组**：一致。主按钮「盘盈单」、次按钮「盘亏单」，分别绑定 `stocktake.create` / `stocktake.delete`。
4. **工具栏**：一致。搜索框后接全部 / 待审批 / 已批准 / 已驳回状态片。
5. **整页版式**：一致。页头 → 工具条 → 列表卡 → 页脚；左侧为 248px v3.0 侧栏，顶栏 60px。
6. **颜色与字号**：一致。页面与外壳只使用 `tokens-v30.css` / `app-v30.css` 的语义令牌和组件类；亮暗主题均由 `applyTheme` 切换。

## 已知数据差异

- 设计稿使用内置演示数据，当前实现读取真实 PostgreSQL 数据，因此单号、公司名、商品名、数量与条数不同。
- 导航红点来自真实 `GET /api/v1/todos`，不是设计稿内置的静态数字。
- 图标组件当前渲染 `<path>`，设计稿使用 sprite `<use>`；两套为等价图标实现，`ui:dom` 会记为已知差异。

## 验收

```powershell
pnpm -C apps/web exec tsc --noEmit
pnpm -C apps/web exec vitest run src/pages/inventory src/pages/reversals
pnpm -r build
node tools/ui-parity/check.mjs --files apps/web/src/pages/reversals/StocktakesPanel.tsx
node tools/ui-parity/structure.mjs --files apps/web/src/pages/reversals/StocktakesPanel.tsx
node tools/ui-parity/tailwind-colors.mjs --files apps/web/src/router/router.tsx,apps/web/src/components/shell/V30InventoryShell.tsx,apps/web/src/pages/inventory/StocktakesPage.tsx,apps/web/src/pages/reversals/StocktakesPanel.tsx
```

本地实测：

- 结构序列：12 项差异，均为 3 个图标节点的 `use/path` 差异（6 条）与真实演示数据差异（6 条）。
- 像素：亮色 8.305%，暗色 4.787%；剩余差异主要来自真实数据条数、文本及图标底座。
