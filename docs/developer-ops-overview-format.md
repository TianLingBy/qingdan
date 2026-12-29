# 运维工作台运行摘要格式（#659 第四阶段）

本文档说明部署侧为运维工作台维护的只读脱敏摘要文件格式与读取边界。工作台只读取**固定路径** `/run/qingdan-ops/summary.json`（隔离测试通过显式读取器注入），不接受任何 HTTP 参数、查询串、环境变量或任意文件路径。

## 1. 文件边界

- 固定路径：`/run/qingdan-ops/summary.json`，普通文件，最大 `16 KiB`。
- 严格 schema：未知字段、任意消息、路径、URL、原始日志、个人或业务数据一律导致 `invalid`，不会透传。
- 新鲜度：以工作台本次数据库采样时刻比较采集时间 `capturedAt`：
  - 超过 `15 分钟` → `stale`（保留旧采集时间与旧数组，明确标记 `DEPLOYMENT_SUMMARY_STALE`，不冒充当前状态）；
  - 超前采样时刻超过 `5 分钟` → `invalid` + `DEPLOYMENT_SUMMARY_FUTURE`；
  - 读取失败/非文件 → `unreadable`；文件不存在 → `missing`；超过大小 → `oversized`。
- 摘要异常不影响工作台统计；`deployment.status` 只表示摘要数据是否有效/新鲜。
- 服务总体状态单独判定：`deployment` 非 `ok` 时为 `degraded`，`service.notices` 仅保留对应文件级 notice，不用旧快照中的告警或备份结果冒充当前异常；摘要有效且新鲜时，若存在 `warning` / `critical` 告警、最新一次备份失败（按真实 `at` 时间取最新，不依赖数组顺序；相同最新时间有失败则从严重）或 `backups` 为空（空备份不等于备份成功），服务也为 `degraded` 并给出稳定有限枚举原因，去重且固定顺序；历史失败后最新成功、仅 `info` 告警或无告警且最新备份成功时服务为 `ok`。
- 后端不调用 shell、不访问 Docker socket、不读取真实备份内容、`.env` 或巡检身份，也不创建定时任务或外发告警。

## 2. 字段

| 字段 | 类型 | 约束 |
| --- | --- | --- |
| `capturedAt` | ISO 8601 datetime | 摘要采集时间 |
| `releases` | 数组 | 最多 10 条；每条仅 `version`（`[0-9A-Za-z][0-9A-Za-z._-]{0,39}`）、`releasedAt`（ISO 8601 datetime）、`commit`（7–12 位小写十六进制短 SHA） |
| `backups` | 数组 | 最多 10 条；每条仅 `at`（ISO 8601 datetime）、`result`（`success` / `failed`） |
| `alerts` | 数组 | 最多 10 条；每条仅 `code` 与 `level`，均为有限枚举，见下 |

告警枚举：

- `code`：`backup_failed`、`backup_stale`、`deployment_unhealthy`、`certificate_expiring`、`disk_pressure`
- `level`：`info`、`warning`、`critical`

## 3. 合成示例（仅示意，不含真实数据）

```json
{
  "capturedAt": "2026-12-29T10:00:00.000Z",
  "releases": [
    {
      "version": "2026.12.29-1",
      "releasedAt": "2026-12-29T09:30:00.000Z",
      "commit": "a1b2c3d"
    }
  ],
  "backups": [
    {
      "at": "2026-12-29T08:00:00.000Z",
      "result": "success"
    }
  ],
  "alerts": [
    {
      "code": "certificate_expiring",
      "level": "warning"
    }
  ]
}
```

## 4. 工作台返回的部署状态

`GET /api/v1/developer/overview` 的 `deployment` 字段：

- `status`：`ok`、`stale`、`missing`、`invalid`、`oversized`、`unreadable`；
- `capturedAt`、`releases`、`backups`、`alerts`：仅在有效或 `stale` 时返回；其余状态均为 `null`；
- `notices`：`DEPLOYMENT_SUMMARY_MISSING`、`DEPLOYMENT_SUMMARY_INVALID`、`DEPLOYMENT_SUMMARY_OVERSIZED`、`DEPLOYMENT_SUMMARY_UNREADABLE`、`DEPLOYMENT_SUMMARY_STALE`、`DEPLOYMENT_SUMMARY_FUTURE`（仅表达摘要文件状态）。

`service` 字段：

- `application`：当前请求应用可达为 `reachable`；
- `database`：本次真实 DB 查询成功为 `ok`，采样时点与 `statistics.sampledAt` 相同；
- `status`：`ok` 或 `degraded`；
- `notices`：文件级 notice（摘要非 `ok` 时）或服务降级原因枚举（摘要新鲜时）：
  - `DEPLOYMENT_ALERT_CRITICAL`：存在 `critical` 告警；
  - `DEPLOYMENT_ALERT_WARNING`：存在 `warning` 告警（仅 `info` 不降级）；
  - `DEPLOYMENT_LATEST_BACKUP_FAILED`：按真实 `at` 时间最新一次备份结果为 `failed`（同一最新时间有失败则从严重）；
  - `DEPLOYMENT_BACKUP_UNKNOWN`：摘要中 `backups` 为空，不能视为备份成功。
  - 顺序固定为 critical、warning、latest failed、backup unknown，并去重。

## 5. 部署侧约定

- 摘要由后续部署流程生成并原子替换该文件；文件内不得写入手机号、员工/客户姓名、凭据、连接串、内部路径、URL 或原始日志。
- 尚未接入摘要维护时，工作台会明确显示 `missing`，不会把缺失数据当作健康状态。
