# QQ 群主自动开发功能（Dev Agent）实施契约

> Lead 规划/契约文档。实现与验证全部由子 agent 执行，Lead 只审阅证据与验收。
> 目标：群主在 QQ 群用显式前缀发起功能/修 bug 需求，机器人完成需求澄清、隔离执行、确定性验收、重启验证与 push；其他人一律拒绝。

## 1. 固定决策

- 触发：`/dev`、`开发`、`修复` 前缀。
- 鉴权：开发功能独立白名单，双键 `(group_openid, member_openid)`，空 = 全部拒绝；`memberRole` 必须为 `owner`；`admin`/`member`/`unknown` 拒绝。
- 看剧诉求：`想看/状态/选N/帮助` 走现有 workflow，不新增第 7 类 LLM intent。
- 执行：独立 clone（不是共享 gitdir 的 worktree）+ `bwrap` 文件系统隔离，基于 `origin/main`，分支 `auto/<jobId>`。
- Agent：OpenCode `/goal`；不通过则 judge loop。Agent 只能改 clone、跑测试、commit；不能 push/restart，不能读 live 仓库、`data/`、`logs/`、gh/ssh/OpenCode 凭据。
- 收尾：机器人确定性执行，不信任 agent 自报；ff 合并 live main → systemd 重启 → 健康校验（必须带 commit 身份）→ push main；失败回滚。
- 通知：被动 ack + 终端消息（复用 `qq_commands.final_reply_*`）+ 拉取式 `/dev 状态`；不承诺多条主动阶段消息。
- 允许改动：源码/测试/文档/新增 additive 迁移；禁止删列/表/数据、依赖变更、force push。
- 高风险路径永远 `branch_only`：`server/src/services/qq/**`、`server/src/services/dev/**`、`server/src/routes/auth.ts`、`server/src/services/settings.ts`、依赖、迁移、认证/权限相关。

## 2. 数据模型（迁移 026）

新增表：

- `dev_jobs`
  - `id`, `group_openid`, `requester_openid`, `requester_role`, `source_message_id` UNIQUE
  - `command_id` REFERENCES `qq_commands(id)` ON DELETE SET NULL
  - `title`, `request_text`, `brief_json`, `risk`
  - `status`, `clarify_round`, `clarify_expires_at`
  - `branch`, `worktree_path`, `base_sha`, `head_sha`, `prev_main_sha`, `merge_sha`
  - `opencode_session_id`, `opencode_pid`, `attempt`
  - `lease_owner`, `lease_expires_at`, `heartbeat_at`, `deadline_at`
  - `verify_level`, `log_path`, `error`
  - `created_at`, `updated_at`, `finished_at`
- `dev_job_events`：`id`, `job_id`, `kind`, `message`, `data_json`, `created_at`
- `dev_job_questions`：`job_id`, `sort_order`, `question`, `answer`, `answered_at`
- `qq_dev_group_allowlist`：`group_openid`, `sort_order`
- `qq_dev_owner_allowlist`：`member_openid`, `sort_order`

索引：`dev_jobs(status, updated_at)`、`dev_jobs(group_openid, created_at)`、`dev_job_events(job_id, id)`。

状态机：

```text
received -> clarifying -> queued -> provisioning -> running -> testing
testing -> merging -> restarting -> verifying -> pushing -> succeeded
any -> blocked | superseded | cancelled | timed_out | failed
merging/restarting/verifying -> rolling_back -> rolled_back | rollback_failed
process lost -> interrupted -> queued (bounded resume) | failed
```

## 3. 设置项

默认值：

- `qqDevEnabled = false`
- `qqDevGroupAllowlist = []`（空 = 拒绝）
- `qqDevOwnerOpenIds = []`（空 = 拒绝）
- `qqDevAutoMergeEnabled = false`
- `qqDevPhaseCEnabled = false`
- `qqDevMaxRuntimeMinutes = 60`
- `qqDevDailyLimit = 3`
- `qqDevHourlyPerGroup = 1`
- `qqDevClarifyTimeoutMinutes = 30`
- `qqDevMaxClarifyRounds = 2`

数组走独立表；`getSettings/updateSettings` 必须与现有 `qq_group_allowlist` 模式一致，并在缓存重建时加载。

## 4. 准入/准出门槛（硬规则）

### 准入门槛

- G0：开关打开；群 + owner openid 双键白名单命中；`memberRole=owner`；provider/appId 一致；显式前缀。
- G1：消息幂等；全局仅 1 个活跃 job；每群每小时 1 个、每日 3 个；无 `push_pending`/`deploy_interrupted`/`rollback_failed`；live main 干净且等于 `origin/main`。
- G2：LLM brief 必须包含目标/现状/期望/验收标准/范围外/风险；最多 3 问、2 轮、30 分钟；只有双键群主能回答；回答必须带 `/dev` 前缀。
- G3：`/goal` 冒烟通过或 judge loop 可用；sandbox 可用；node_modules 只读；模型凭据代理可用；60 分钟 wall clock；高风险需求默认 branch_only。

### 准出门槛

- E0：agent 正常退出；无残留进程；新 commit；clone 干净；分支已 push。
- E1：沙箱无越权访问/外联；无 push/systemctl/gh/sudo 成功；违规即 security_violation。
- E2：diff 白名单；禁止依赖/删迁移/删列删表/密钥；diff 上限 40 文件、3000 行；protected path 强制 branch_only。
- E3：在全新 clone 的 branch tip 上复跑；按 `AGENTS.md §7.2` 选 S/M/L；0 fail；`tsc` 0；前端 `build:web` 0；证据落盘。
- E4：全局 merge 锁；live 干净；`live HEAD = origin/main = base_sha`；branch tip = E3 sha；`merge --ff-only`；迁移号无冲突。
- E5：finalizer 用 `systemd-run --user --collect --no-block`；`stop -> reset-failed` 后重启；MainPID 变化；`/api/health` 的 `build.commit=head_sha`；`/api/health/ready.status='ready'` 且 database/frontendBuilt 为 true；schema 匹配；worker 心跳新鲜；90 秒内 `NRestarts <= 2`。
- E6：E5 通过后 `git push origin HEAD:main`；远程 SHA = 本地；失败重试 3 次；禁止 force。
- E7：终端消息写入 `qq_commands.final_reply_text`，复用退避重试；失败保持 pending；网页可见。

### 回滚

- R0：仅 E5 失败且尚未 push main 时。
- R1：stop -> reset-failed -> `git reset --hard prev_main_sha` -> start -> 验证旧 commit；120 秒内完成。
- R2：回滚失败 -> `rollback_failed`，自动关闭 dev，通知人工。
- R3：已 push main 后不回滚历史，只能新 commit revert。

## 5. 分阶段启用

- Phase A（默认）：`qqDevAutoMergeEnabled=false`，只 push 分支，不合并/不重启/不 push main；连续 3 个 job 通过 E0–E3 才准入 Phase B。
- Phase B：允许 S/M、无迁移、无前端产物、无 protected paths 的自动合并；连续 3 次成功 + 1 次回滚演练才准入 Phase C。
- Phase C：允许 M/L、additive migration、`public/` 构建产物；protected paths 永远 branch_only。

## 6. 实现切片与写入范围

### Slice 1：准入、状态机、澄清

写入范围：

- `server/src/db/migrations/026_qq_dev_jobs.sql`（新建）
- `server/src/services/settings.ts`
- `server/src/routes/settings.ts`
- `server/src/services/qq/dev-command.ts`（新建）
- `server/src/services/dev/intake.ts`（新建）
- `server/src/services/dev/jobs.ts`（新建）
- `server/src/services/dev/types.ts`（新建）
- `server/src/services/qq/workflow.ts`
- `server/src/routes/dev.ts`（新建，只读任务列表/状态）
- `server/test/65-dev-intake.test.ts`（新建）
- `server/test/66-dev-jobs.test.ts`（新建）
- `docs/implementation/api-contract.md`（追加 dev 接口/表/状态）
- `docs/implementation/verification.md`（追加证据）

不实现：真实 agent 执行、worktree/clone、finalizer、自动合并。

### Slice 2：沙箱执行器（只出分支）

- 独立 clone、bwrap、模型凭据代理、OpenCode `/goal`/judge loop、diff 策略、确定性验收。
- 测试 `67-dev-runner.test.ts`、`68-dev-git.test.ts`、`69-dev-policy.test.ts`。
- `autoMerge` 固定 false。

### Slice 3：Finalizer 与上线

- `scripts/dev-finalizer.mjs`、systemd transient unit、health commit 校验、ff 合并、回滚、push、outbox。
- 测试 `70-dev-finalizer.test.ts` + 真机 V1–V3。

### Slice 4：设置页与可观测性

- `web/src/pages/Settings.tsx`、`web/src/api.ts`、`web/src/types.ts`、任务列表/状态/取消、部署文档。

### Slice 5：真实 E2E 与分阶段启用

- Phase A 3 次 canary → Phase B → Phase C。
- 真机 V4–V10。

## 7. 验收命令（子 agent 执行）

- Slice 1：`node --test server/test/65-dev-intake.test.ts server/test/66-dev-jobs.test.ts` + `npx tsc -p tsconfig.json --noEmit`；回归 `00 01 15 21 32-qq-reliability 47`。
- 证据：`artifacts/implementation/<slice>/<runId>/`；独立验收：`artifacts/lead-acceptance/<runId>/`。
- 不得跑全量，除非判定为 L；迁移/settings/QQ/worker 共享接缝按 `AGENTS.md §7.3` 可判 L。

## 8. 非目标（本阶段不做）

- 不自动修改 `.env`、`data/`、`logs/`、凭据。
- 不自动删除用户数据/媒体。
- 不自动 force push 或重写历史。
- 不让 agent 决定是否上线；上线只由确定性门槛决定。
