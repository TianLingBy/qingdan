# 演示库种子数据（与设计稿 v3.0 同构）

为什么单独一个脚本，而不是改 `apps/api` 的 `seed.ts`：

- `apps/api/**` 在冻结清单里（`docs/BACKEND-FROZEN.md`），业务单据也不该用 SQL 直插绕过状态机；
- 这个脚本只打 HTTP API，等于替演示租户「手工点一遍」，任何时候都能重跑。

## 用法（本机 E 盘部署）

```powershell
# 1) 签发一个一次性登录码（写进库里，不走短信）
pwsh -NoProfile -File 'E:\qingdan-server\issue-login-code.ps1' -Phone 10000000001 -Code 000000

# 2) 灌数据（自签证书，先关掉 TLS 校验）
$env:NODE_TLS_REJECT_UNAUTHORIZED='0'
node tools/demo-seed/seed.mjs --phone 10000000001 --code 000000
```

可选：`--base https://qingdan.internal`（默认值）。

## 灌什么

| 类型 | 数量 | 目的 |
| --- | --- | --- |
| 商品 / 客户 / 供应商 / 加工厂 | 5 / 4 / 4 / 3 | 名称与规格照稿子（`SKU` 那组） |
| 采购单 A | 10（进行中 3、在途 3、已完成 3、已取消 1） | 四个状态片都有数、表格有多行 |
| 销售单 E | 6（其中 2 张已发货） | 依赖 A 单到货生成的批次 |
| 加工单 B | 3 | 引用同一批原料批次 |
| 盘点单 | 3（待审批 / 已批准 / 已驳回各一） | 三种状态都有 |

已完成的采购单会生成真实库存批次，所以「库存数量 / 库存流水 / 批次下拉」同时有数据。

## 已知边界

- **重复跑会重复建单**（主数据按名称复用，单据每次都新建）——演示库允许，想要干净就重建库再跑一次 `pnpm -C apps/api migrate`。
- 单号由服务端按 D16 生成、时间是当下，**不可能和稿子逐字相同**；所以像素关比的是遮掉数据区之后的版式（见 `tools/ui-parity/pixel.mjs` 的 `MASK_SELECTORS`）。
- 状态机类端点都必须带 `If-Match`（缺了是 428），脚本里 `etag(version)` 就是干这个的。
- Cookie 认证的非安全请求必须带同源 `Origin`/`Referer`，脚本已自动补。
