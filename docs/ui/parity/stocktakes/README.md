# 盘点页 v3.0 对照记录

基线：`origin/main@7894958`

## 证据

| 文件 | 内容 |
| --- | --- |
| `design-light.png` | 设计稿 `design/v3.0/index.html#stocktakes`，1440 亮色 |
| `actual-light.png` | `/stocktakes` 实现页，1440 亮色，老板身份 |
| `actual-dark.png` | `/stocktakes` 实现页，1440 暗色，老板身份 |
| `actual-form.png` | 点击“盘盈单”后的表单反馈 |

本地演示库当前没有盘点单，所以实现图为空态；设计稿为演示数据态。两边表头、工具栏、
按钮与整页结构仍按同一位置对照。

## 六问

1. **标题与副标题**：一致。标题均为“盘点”；副标题逐字保留盘盈/盘亏端点、
   `D47 / D67` 与“驳回必须写原因”。
2. **表头 / 列**：一致。8 列依次为“盘点单 / 类型 / 公司 / 商品 / 差异 / 状态 / 说明 / 操作”。
   其中“公司”按 PR #500 的最终裁定，替代后端不存在的“仓库”。
3. **右上按钮组**：一致。左侧主按钮“盘盈单”，右侧次按钮“盘亏单”，顺序和主次色一致；
   无权限时按 `stocktake.create` / `stocktake.delete` 分别禁用并写明权限。
4. **工具栏**：搜索框 → 全部 / 待审批 / 已批准 / 已驳回状态片，顺序一致。
   搜索占位逐字保留“搜索盘点单、仓库、商品…”。实现额外保留下方“当前筛选”一行，
   这是 #433 第 4 条明确要求，不是自行增加的视觉元素。
5. **整页版式**：一致。单列：页头 → 工具条 → 列表卡 → 页脚；开单表单在点击按钮后原位展开。
6. **颜色与字号**：页面只使用 `tokens-v30.css` 的语义变量与 `.btn/.chip/.st/.card` 等底座类；
   盘点差异使用 `.pos/.neg`，无自造色或 Tailwind 调色板类。

## 数据和交互例外

- **数据行数量不同**：设计稿是 4 条演示数据；本地验收库当前为 0 条，因此实现图显示四态中的 empty。
- **应用外壳不同**：侧栏、顶栏与品牌区由独立单 #503 负责，本单只改盘点页面主体；
  本 PR 没有扩大范围去改公共外壳。
- **开单字段不同**：稿子的演示弹窗写“仓库 / 商品 / 差异数量”，后端冻结契约为
  `batchId / bookQty / actualQty / remark`。实现使用真实契约字段；这是数据源替换，不新增后端能力。
- **商品名**：列表只返回 `batchId`，实现通过 `inventory/batches` 映射 `productId`，
  再通过商品名簿显示名称；任一步取不到时显示 `—`。
- **驳回原因**：已驳回行显示 `rejectReason`，其余状态显示 `remark`；空值显示 `—`。

## 机器验收

```text
node tools/ui-parity/check.mjs 盘点             PASS
node tools/ui-parity/structure.mjs \
  --files apps/web/src/pages/reversals/StocktakesPanel.tsx   PASS（缺口 0）
node tools/ui-parity/tailwind-colors.mjs \
  --files apps/web/src/pages/reversals/StocktakesPanel.tsx,\
apps/web/src/pages/inventory/StocktakesPage.tsx             PASS（0 处）
```
