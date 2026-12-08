# 轻单项目记忆（项目根 AGENTS.md）

本文件只对 `D:\快捷方式\工作台\dsh\Qingdan`（`github.com/TianLingBy/qingdan`）生效。**DSH 全局记忆在 `C:\Users\32800\.dsh\AGENTS.md`**，两边不重复：全局记「每次会话都要遵守的行为约定 + 本机环境结论」，这里记「这个项目的派活与进度口径」。

## 有疑惑就直接问用户，不许猜（2026-11-13 用户新增规则）

- 任何**疑惑、不确定、有多种可能性**的地方——需求边界、验收口径、优先级、某个数字/字段从哪来、要不要动某个文件、选哪种实现、这活算谁的——**一律当场直接向用户提问**，不许挑一个"看起来最合理"的默认值往下做，也不许先做一版让用户回头改。
- 问法：一个决策点一个问题，附上**我倾向的候选答案 + 选它会影响什么**，让用户一句话就能拍板；多个决策点可一次列全，不要挤牙膏式来回问。
- 唯一的例外：**客观事实类**（能靠命令、代码、文档、issue 查清的）先去查，查不到、查到互相冲突、或查到结果与用户说法不一致时，再带着「我查到了什么」去问。事实不用问，判断必须问。
- 与上面「不派发的：需求澄清、口径裁定」一致：澄清是 DSH 自己的活，不外派给 Claude Code / Codex 去替用户猜。

## 权限模型铁律：没有"职位"，只有权限点（2026-11-15 用户拍板）

用户原话：「大部分权限都是按这个权限表来做的，你不要说固定死哪个职位，只是说我们在设计这个职位的时候呢，默认是有这些权限的。」

- **权限 = 功能域 × 动作**，唯一真源是 `packages/contracts/src/domains.ts`：25 个 domain × 11 个动作（`read` 查 / `read_all` 看全部 / `create` 建 / `update` 编 / `approve` 审 / `ship` 出 / `delete` 删 / `merge` 合并主数据 / `view_price` 看价 / `view_handler` 看经手人 / `export` 导）。scope 形如 `internal_trade.ship`。
- **代码里永远不写角色判断**：不出现 `if (role === 'finance')`、`isManager`、`isAdmin` 这类常量。一律 `requireScope(principal, '<action>')` / `allowsScope(...)`。职位（老板/财务/仓管/开发者）只是**权限设置页里的默认预设**，本质是一组被授予的 scope，随时可按人增删。
- **一个动作只对应一件事**。别为了让功能跑起来借用相邻动作（2026-11-15 的真实教训：把「发货」挂到 `update` 上，等于"能改单的人就能发货"，老板再也拆不开这两个权限）。发货/出库一律用 `ship`。
- **新增 domain 或 action 必须同时改**：`packages/contracts/src/domains.ts` 与 `docs/decisions.md`。模块不得自造 key。
- **回答用户时不要说"只有财务能撤"这种话**，要说"谁被授予了 `internal_trade.ship`，谁就能撤"。
- 前端权限配置页已支持全部 11 个动作（`apps/web/src/lib/access.test.ts`），新权限点不用另做界面。

## 权威基线：后端说了算，现有前端不算参考（2026-11-16 用户拍板）

用户原话：「仓库目前的前端都是不完善的，不能作为真实参考意见。现在的功能都是按照后端来开发的，所以后端的功能一定要完善。」

- **功能是否存在，只认三样**：`packages/contracts/src/*.ts` 的契约、`apps/api/**` 的实现、`apps/api/migrations/*.sql` 的表结构。`apps/web/**` 的现有页面是半成品，只能当"曾经有过一种写法"，**不能当能力证明，也不能用来反驳"某功能缺失"**。
- **写报告 / 开 issue / 判可行性时，主语是"后端有没有这个能力"**，不是"前端页面有没有这个按钮"。反过来，谁也不许因为"前端已经有页面"就认为功能已实现。
- **判副作用只看用例层**：`apps/api/src/modules/*/usecases/*.ts` 里有没有调 `stockFlowPort()`、`settlementDraftPort()` 这类端口。只看 `repo.ts` 的 `UPDATE … SET status` 会误判成「不写库存」（2026-11-15 踩过两次）。
- **判权限只看契约 `action` + 后端 `requireScope`**，不看前端按钮的 `disabled`。前端判断只作"页面还没跟上"的证据。
- **派 issue 到人之前先看现实**：这个人手上有没有活、这块归不归他（`docs/TEAM-PLAN.md` 与 `docs/OWNERSHIP.md`）。宁可自己先做主线部分，也别按理想分工把活派给正在别处忙的人。派不出去就明说卡在谁身上。
- **派给前端的 issue 必须写三段**：后端已提供哪些端点（含 `action` 与 `If-Match`）、必须接哪几个、后端没有所以**不许画**哪些。缺第三段等于让前端自己猜，猜出来的就是"不能实现的功能"。

## 多智能体路由

**团队模型**：DSH = 中间人/负责人；**代码活 → Claude Code**；**杂项 → Codex**；两者都接 DeepSeek，且都能自建子团队。

- **DSH（我）职责**：接指令 → 拆任务 → **判断并安装所需技能/MCP/联网工具**（要什么装什么，装完登记）→ 派活 → 跑验收 → 统一提交/开 PR → 汇报。不闷头写业务代码（小改动除外）。
- **代码活 → `conductor_dispatch(agent:"claude-code")`**：Claude Code CLI 2.1.197，`ANTHROPIC_BASE_URL=https://api.deepseek.com/anthropic`、`deepseek-chat`；实现/重构/测试/代码审查。项目子代理在 `.claude/agents/*.md`。
- **杂项 → `conductor_dispatch(agent:"codex")`**：Codex CLI **0.154.0**（`D:\WorkBuddyData\npm-global\codex.exe`；桌面 App 自带的是 0.166.0-alpha.6，别混），派活时插件注入 `CODEX_HOME=C:\Users\32800\.codex-deepseek` 走 DeepSeek（`model_provider=deepseek`、`deepseek-flash`）；文档整理、资料整理、脚本配置、CI、批量改名、Office、排错。`multi_agent` 已开启。
- **不派发的**：探索性讨论、需求澄清、口径裁定、给用户看的解释——自己回答。
- **联网**：默认用 DSH 自带 `web_search`/`web_fetch`；Codex 的 `web_search` 当前 `disabled`，要给 Codex 联网就直调 CLI 加 `-c web_search="live"`（conductor 透传不了自定义旗标）。
- **派发硬规则**：任务自包含（绝对路径 + 写范围 + 依据 + 验收命令）；单次硬超时 180s，大活拆小；外部代理只写不提交；验收只看命令退出码与输出关键行。
- 派发前不确定范围先 `dryRun: true`。

## 团队任务与进度：GitHub 唯一来源

- **GitHub 是团队唯一的任务与进度来源**：所有成员一律在 GitHub 上连接团队仓库（工程仓 `https://github.com/TianLingBy/qingdan`，私有），并通过 GitHub issue 领取工作任务、汇报进度；任务与进度只认 issue / PR 状态。
- 分工不变：DSH 仍负责具体干活（代码、文档、通知、验收），但「谁做什么、做到哪了」一律以 GitHub 为准。**不要把任务状态快照写进本文件**——过期快照只会误导。
- 派活纪律：代码活 → `conductor_dispatch(agent:"claude-code")`（拆到 180s 内），杂项/文档 → Codex，DSH 只做拆解、验收、提交与汇报；不替队友写他们模块的业务代码（2026-11-07 越界代做教训）。

## GitHub 主仓与 Gitee 只读镜像红线（2026-12-08 用户拍板）

- **唯一主仓**：`origin`（`https://github.com/TianLingBy/qingdan.git`）是唯一协作与开发主仓库；Gitee（`https://gitee.com/itslabgithubex/lightorder.git`）仅作 `main` 的只读镜像备份，由 `.github/workflows/mirror-gitee.yml`（使用仓库 Secrets `GITEE_USERNAME` / `GITEE_TOKEN`）在每次合入 `main` 后自动快进同步。团队成员与各 agent 正常提 PR 仍只走 GitHub `origin`，无需配置 Gitee 账号。
- **禁止改动或替换 `origin`**：任何 agent 不得修改 `origin` 地址，也不得给 `origin` 配置双 `pushurl`（防止一端失败卡死 GitHub 主流程）。
- **禁止私自向 Gitee 推开发分支或强推**：不得把临时分支、`feat/*` / `fix/*` 或未提交改动推到 Gitee，也不得擅自 `--force` 覆盖 Gitee `main`。
- **仅允许的无副作用手动补推**（仅当用户明确要求临时同步 `main` 时使用，不改 `.git/config`、不切工作区）：先 `git fetch origin main`，再执行 `git push https://gitee.com/itslabgithubex/lightorder.git FETCH_HEAD:refs/heads/main`。

## 并发 worktree 隔离与不越权合入纪律（2026-12-08 用户拍板）

- **共享对象库隔离**：多个 agent / worktree 共享同一 `.git` 对象库时，禁止在别人占用的工作区或主工作区执行 `checkout`、`commit`、`reset` 或 `git gc --prune=now`；跨分支独立变更须基于 `origin/main` 另建临时 worktree 操作，完成后清理。
- **不越权合入超出当前授权的 PR**：任何 agent 不得擅自代合超出当前任务授权范围的 PR（尤其是涉及外部仓库同步、CI 护栏或冻结清单变更的 PR），也不得擅自开启自动合并；若因分支保护 `strict: true` 需与其他批次排队合并，须先协调或待负责人确认合并顺序后再处理，不得抢跑合入。

## 项目内真源文档

- 团队计划与分工：`docs/TEAM-PLAN.md`
- 部署与验收：`docs/deploy.md`、`docs/DEV-SETUP.md`、`docs/acceptance-2026-11-12.md`、`docs/local-acceptance-2026-11-12.md`
- 架构决策（ADR）：`docs/adr-0001-tech-stack.md`、`docs/adr-0002-settlement-settled-at.md`、`docs/adr-0003-purchase-products-company-d15.md`
- 模块清单与模板：`docs/module-inventory.md`、`docs/module-template.md`、`docs/module-report.md`
