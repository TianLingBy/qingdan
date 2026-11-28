# v3.0 前端重做 · 第一批（单据 5 页 + 冲正页）

本目录是 #431「重做第一批」的全部验收材料。一页一份记录（改了什么、与稿子逐块对照的结论、
有意差异及理由），外加两份横向材料。

## 先看这两份

| 文件 | 看什么 |
| --- | --- |
| `parity-audit.md` | 机器逐块对照的方法与六页结果（132 项分类：一致 / 数据依赖 / 已登记 / 真不一致） |
| `decisions.md` | **待拍板清单 D1–D8** —— 重做期间遇到的所有「不是我能单方面定」的口径问题 |

## 六页

| 页 | 记录 | 截图（1440×1000 同宽） | PR | 与稿子的差别 |
| --- | --- | --- | --- | --- |
| 采购单 A（样板） | `purchase.md` | `purchase-{before,after,proto}.png` + `purchase-after-detail.png` | #481 | 少「导出 CSV」（#425 本期不接） |
| 加工单 B | `processing.md` | `processing-{before,after,proto}.png` | #482 | 表头不可排序（契约无 sort） |
| 销售单 E | `sales.md` | `sales-{before,after,proto}.png` + `sales-after-detail.png` | #490 | 少「毛利率」列、少「待审批」片（均登记 waiver） |
| 内部交易单 N | `internal.md` | `internal-{before,after,proto}.png` + `internal-after-detail.png` | #491 | 表头不可排序（契约无 sort） |
| 结算单 C | `settlement.md` | `settlement-{before,after,proto}.png` + `settlement-after-detail.png` | #493 | 多「提成比例配置」按钮（唯一入口）、不可排序 |
| 冲正单据 R/S/I | `reversals.md` | `reversals-{after,proto}.png` | #494（同 PR） | **三栏只读 vs 同页分栏 + 表格**，见 D6 |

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
node tools/ui-parity/audit-pages.mjs
```

## 一份页面记录里都有什么

1. 页面 / 稿子（`design/v3.0/index.html` 的哪一段）/ 截图 / 机器验收结果；
2. **逐块自查表**：稿子的每个块 → 实现 → 一致 / 有意差异；
3. **量化对比**：`getComputedStyle` 的八项密度（标题、说明、表头字号与行高、行高、等宽字号、统计片高、横向溢出）；
4. **有意差异**：每条都写「为什么不是漏做」，能登记 waiver 的登记在 `tools/ui-parity/anchors.json`；
5. 验收：机器验收 / 测试数 / 实测过的交互。
