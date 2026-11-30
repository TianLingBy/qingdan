# 库存流水页 v3.0 对照

日期：2026-11-30  
页面：`/inventory-flows`  
设计真源：`design/v3.0/index.html` 的 `PG['inventory-flows']`（1707-1728）  
实现：`apps/web/src/pages/inventory/InventoryFlowsPage.tsx`

## 同宽对照

- 亮色：`compare-light.png`
- 暗色：`compare-dark.png`
- 稿子与实现各自原图：`design-*.png` / `actual-*.png`

截图环境：Chrome、1440×1000、DPR 1、老板身份、真实库存流水接口与本地演示数据。

## 六问

1. **标题与副标题**：一致。标题为「库存流水」，说明逐字使用稿子的
   「解释「可用量为什么变」。只追加、不修改（D2）：类型 / 变动量 / 来源单据 /
   经手人（流水本身不带金额）。」
2. **表头 / 列**：一致。6 列依次为发生时间 / 批次 / 类型 / 变动量 / 来源单据 /
   经手人，没有金额列。变动量从批次对应的商品资料补单位；来源单据统一压成设计稿
   同形的 `E-2611-0002`（类型-年月-流水），完整原始 ID 留在悬停提示和链接中。
3. **右上按钮组**：一致。右上角有「导出」，位置、图标和文案按稿子；权限为
   `inventory_flow.export`，无权限时按钮禁用并显示原因。
4. **工具栏**：一致。搜索框 → 全部 / 入库 / 出库 → 右侧「只追加，不允许改历史流水」。
   入库 / 出库由 `delta` 正负派生；图标按稿子的 inline + `vertical-align:-2px`
   对齐；没有伪造稿子里的锁定 / 调整筛选项。
5. **整页版式**：一致。单列页头 → 工具栏 → 表卡 → 页脚；表头、行高、卡片、
   空 / 加载 / 错误三态结构均照稿子。流水接口仅支持游标分页，页脚因此只提供
   上一批 / 下一批，不伪装全量页码。
6. **颜色与字号**：一致。字段状态使用 `--ok` / `--bad` 语义变量，其余样式来自
   `tokens-v30.css` / `app-v30.css`；没有新增颜色字面量。

## 数据口径说明

- **导出数据**：冻结后端没有库存流水导出端点，按钮导出当前筛选后的已加载流水为
  UTF-8 CSV。文件名、表头、单位与来源单据格式均和页面一致。
- **锁定 / 调整类型**：契约没有 `type` 字段。按负责人已拍板的 D2=A，只按
   `delta` 正负派生入库 / 出库，不造锁定、调整标签。
- **真实数据差异**：截图实现使用真实接口，当前只有 5 条流水；稿子为 15 条演示数据。
  来源单据已压成设计稿同形格式，完整来源 ID 保留在悬停提示和链接中。
- **游标分页**：真实契约只有 `cursor/limit`，页脚显示上一批 / 下一批，不显示稿子
  演示数据的两页页码。

## 本地验收

已通过：

- `pnpm -C apps/web exec tsc --noEmit`
- `pnpm -C apps/web build`
- `pnpm -C apps/web exec vitest run src/pages/inventory src/pages/reversals src/lib/detail-route.test.ts`
  （7 files / 84 tests）
- `node tools/ui-parity/check.mjs 库存流水`
- `node tools/ui-parity/structure.mjs 库存流水`
- `node tools/ui-parity/component-only.mjs --files apps/web/src/pages/inventory/InventoryFlowsPage.tsx`
- `node tools/ui-parity/colors.mjs`
- `node tools/ui-parity/verbatim.mjs`
- `node tools/ui-parity/tailwind-colors.mjs --files apps/web/src/pages/inventory/InventoryFlowsPage.tsx,apps/web/src/lib/detail-route.ts`

`ui:dom` / `ui:pixel` 的剩余差异与 SVG 图标内部表示和真实行数有关；
亮色像素差异约 22.049%。同宽人工对照图见 `compare-light.png` / `compare-dark.png`。
