# QQ 群主自动开发功能（Dev Agent）实施契约

> Lead 规划/契约文档。实现与验证全部由子 agent 执行，Lead 只审阅证据与验收。
> 目标：群主在 QQ 群用显式前缀发起功能/修 bug 需求，机器人完成需求澄清、隔离执行、确定性验收、重启验证与 push；其他人一律拒绝。

> **状态说明（2026-12-20）**：Slice 1–4 已实现；Slice 2B2 的“待验收/未做自动合并与 finalizer”是当时阶段记录，后续 Slice 3A/3B 已实现 finalizer 与自动合并（见下文 Slice 3A/3B 与 `api-contract.md` §10.9–§10.10）。Slice 5 真机 E2E/分阶段启用状态以 `verification.md` 记录为准。

## 1. 固定决策

- 触发：`/dev`、`开发`、`修复` 前缀。
- 恢复：`/dev 重试`（兼容 `/dev 继续` / `/dev重试` / `/dev retry` / `/dev resume`）对
  `paused` 任务或历史 `clarifying` 任务用已存问答重新分析，无需重发需求或重答问题；
  未答问题直接忽略，历史 `clarifying` 不因自身是活跃任务而被阻断。
- 鉴权：开发功能独立白名单，双键 `(group_openid, member_openid)`，空 = 全部拒绝；`memberRole` 必须为 `owner`；`admin`/`member`/`unknown` 拒绝。
- 看剧诉求：`想看/状态/选N/帮助` 走现有 workflow，不新增第 7 类 LLM intent。
- 执行：独立 clone（不是共享 gitdir 的 worktree）+ `bwrap` 文件系统隔离，基于 `origin/main`，分支 `auto/<jobId>`。
- Agent：OpenCode `/goal`；不通过则 judge loop。Agent 只能改 clone、跑测试、commit；不能 push/restart，不能读 live 仓库、`data/`、`logs/`、gh/ssh/OpenCode 凭据。
- 收尾：机器人确定性执行，不信任 agent 自报；ff 合并 live main → systemd 重启 → 健康校验（必须带 commit 身份）→ push main；失败回滚。
- 通知：被动 ack + 终端消息（复用 `qq_commands.final_reply_*`）+ 拉取式 `/dev 状态`；不承诺多条主动阶段消息。
- 允许改动：源码/测试/文档/新增 additive 迁移；禁止删列/表/数据、依赖变更、force push。
- 高风险路径默认 `branch_only`：`server/src/services/qq/**`、`server/src/services/dev/**`、`server/src/routes/auth.ts`、`server/src/services/settings.ts`、依赖、迁移、认证/权限相关。Phase C 的 additive 迁移例外及 watchdog 来源自动修复任务的 watchdog 专属路径例外见 §5。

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
testing -> branch_ready (Phase A, autoMerge=false)
testing -> merging -> restarting -> verifying -> pushing -> succeeded
any -> blocked | superseded | cancelled | timed_out | failed
merging/restarting/verifying -> rolling_back -> rolled_back | rollback_failed
process lost -> interrupted -> queued (bounded resume) | failed
verifying -> pushing -> succeeded | push_failed
restarting/verifying -> deploy_failed (无法恢复的部署失败；需人工)
finalizer lost -> deploy_interrupted -> verifying | rolling_back
paused -> clarifying | queued (仅 `/dev 重试` 恢复路径)
```

`branch_ready` 是 Phase A（Slice 2A）的唯一成功终态：分支 `auto/<jobId>` 已推送，
但**没有**合并 `main`、没有重启、没有 push main。所有终态行不可再迁移。

Slice 2A 的进程内执行顺序固定为：

```text
claim queued -> clone（独立 clone + auto/<id> from origin/main） -> brief 文件
-> agentRunner（可注入；默认返回“真实执行器未启用”） -> 新 commit + clean 校验
-> diff 策略 -> 在“全新 branch-tip clone”上确定性验收 -> push auto/<id>
-> branch_ready
```

任一失败 → `failed`；取消 → `cancelled`；超过 `qqDevMaxRuntimeMinutes` → `timed_out`；
进程丢失 → lease 过期回收为 `interrupted`，最多重试 2 次后 `failed`。
lease 回收只覆盖 `provisioning/running/testing/merging`（进程内执行器所有）；
`restarting/verifying/pushing/rolling_back` 的 owner 是进程外 finalizer，只由 10 分钟 marker
扫描恢复，绝不因 lease 过期重新入队。
`qqDevAutoMergeEnabled=true` 在 Slice 2A/3A 不改变行为（只记事件 `auto_merge_disabled`）；
Slice 3B1 起按 Phase B/C 门槛启用自动合并（见 §5 与 Slice 3B1）。

自动合并成功只到 `restarting`：`runner.ts` 只做预检 + `git merge --ff-only` + 启动
finalizer，**不**在应用进程内重启服务或 push main。预检失败分别落：

- live 工作区脏 / 分支 tip 不一致 / 迁移编号冲突 / merge 锁忙 / 非 ff → `blocked`（保留分支）；
- `origin/main` 已前进 → `superseded`（保留分支）；
- finalizer 启动失败 → `git reset --hard prev_main_sha` → `deploy_failed`。
- `push_failed` / `rollback_failed` / `deploy_interrupted` 存在时，新 dev brief 一律拒绝
  （`上一次自动上线未收尾，请先处理任务 #<id>`）。

Slice 3A 的部署终态（与内部状态区分）：

- `push_failed`：live 新代码健康、`main` 未推送成功；终态但需人工补 push，不回滚历史。
- `deploy_failed`：部署失败且没有可恢复的回滚（例如 live 未被安全切换）；终态，需人工。
- `deploy_interrupted`：finalizer 进程/命令中断，live 状态未知；**非终态**，下一次 finalizer
  必须重新做健康验证再进入 `verifying` 或 `rolling_back`，期间阻止新任务。
- `rolled_back` / `rollback_failed` 仍是回滚结果；`rollback_failed` 会自动关闭 `qqDevEnabled`。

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
- G1：消息幂等；全局仅 1 个活跃 job；每群每小时 1 个、每日 3 个；无 `push_failed`/`deploy_interrupted`/`rollback_failed` 待处理；live main 干净且等于 `origin/main`。
- G2：LLM brief 必须包含目标/现状/期望/验收标准/范围外/风险；**新需求不再向群主提问**，缺失信息由模型或服务端采用最合理的推荐默认值补全并写入 `brief.risk` / `brief.outOfScope`；只有历史 `clarifying` 任务仍接受双键群主带 `/dev` 前缀的回答。分析请求的输出上限为 `max_tokens=100000`（按需求设定；provider/model 高于自身限制时可能 clamp 或拒绝，拒绝走 `HTTP nnn` 错误回复）。
- G3：`/goal` 冒烟通过或 judge loop 可用；sandbox 可用；node_modules 只读；模型凭据代理可用；60 分钟 wall clock；高风险需求默认 branch_only。

### 准出门槛

- E0：agent 正常退出；无残留进程；新 commit；clone 干净；分支已 push。
- E1：沙箱无越权访问/外联；无 push/systemctl/gh/sudo 成功；违规即 security_violation。
- E2：diff 白名单；禁止依赖/删迁移/删列删表/密钥；diff 上限：源码/配置 40 文件、3000 行，前端构建产物单独上限 120（`diff_too_many_generated_files`）；protected path 强制 branch_only（Phase C additive 迁移例外、watchdog 来源自动修复任务在 Phase C + 自动上线开启时的 watchdog 专属路径例外见 §5）。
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
- Phase C：允许 M/L、additive migration、`public/` 构建产物；除 additive migration 与“watchdog 来源自动修复任务可自动合并 watchdog 专属路径”外，protected paths 仍 branch_only；其它受保护路径不变。

Slice 3B1 已在代码层实现三档门槛（`decideAutoMerge()`）；真机 canary 与逐档开启仍属
Slice 5。任何一档都不允许 app 进程内 push main/重启——只有 finalizer 能做。

## 6. 实现切片与写入范围

### Slice 1：准入、状态机、推荐默认定稿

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

### Slice 2A：可注入执行器 + Git/策略/确定性验收（只出分支）

- 独立 clone、分支/base 校验、注入式 agent runner、diff 策略、S/M/L 测试选择、clean 复检、push 分支。
- 测试 `67-dev-runner.test.ts`、`68-dev-git.test.ts`、`69-dev-policy.test.ts`。
- 不启动真实 OpenCode，不实现 bwrap；`autoMerge` 固定 false。

### Slice 2B：真沙箱 + OpenCode Goal 驱动

拆成两个可独立验收的切片，避免把“骨架”与“真实模型冒烟”混在一次验收里。

#### Slice 2B1：沙箱/模型代理/配置/驱动骨架（本次）

- `server/src/services/dev/sandbox.ts`：`buildBwrapArgs()` + `runInSandbox()`。
  - `--die-with-parent --unshare-pid --unshare-uts --unshare-ipc`；
    **不** `--unshare-net`（模型 API 需要网络）。
  - 只绑定：存在的系统只读目录（`/usr` `/bin` `/lib` `/lib64` `/sbin`）、必要的
    `/etc` 文件（resolv.conf/hosts/passwd/group/nsswitch.conf/ld.so*/ssl）、
    node/opencode 二进制及目录、jobRepo（rw）、`node_modules`（ro，挂在
    `<jobRepo>/node_modules`）、jobHome（rw）。
  - 不绑定：live repo、`data/`、`logs/`、`artifacts/`、`~/.config/gh`、`~/.ssh`、
    `~/.local/share/opencode`、`~/.config/opencode`；`assertSafeBindSource` 直接拒绝。
  - `--clearenv` + 白名单；`HOME/XDG_*/TMPDIR` 强制指向 jobHome。
  - `runInSandbox`：bwrap 以独立进程组启动，超时/`AbortSignal` 取消时 SIGKILL 整个进程组；
    stdout/stderr 落 `logDir/agent.log`；argv 写入日志时对 `--setenv` 值脱敏。
- `server/src/services/dev/llm-proxy.ts`：每 job `127.0.0.1:随机端口` + 随机 bearer token；
  `POST /v1/chat/completions`（JSON/SSE 透传）注入真实 key、UA、opencode.ai 时补
  `x-opencode-session`；`GET /v1/models` 返回当前模型；其它 404、无 token 401；
  请求体上限 2MB、首字节超时 60s、硬上限 20min；不记录 key/body，上游错误只回
  `upstream_error` / `upstream_unavailable`。
- `server/src/services/dev/agent-config.ts`：生成 per-job `opencode.json`
  与 `brief.md`，写入 `<jobHome>/.config/opencode/`（沙箱内唯一挂载的配置目录），
  `XDG_CONFIG_HOME=<jobHome>/.config`。provider 为 `devproxy`（openai-compatible），只写
  `DEV_AGENT_LLM_KEY` 这个 env 名与代理 URL，不写真实 key；agent `dev-autopilot`
  允许 edit，显式 deny `git push`/`systemctl`/`gh`/`sudo`/webfetch/websearch。
- `server/src/services/dev/agent.ts`：`buildOpencodeInvocation()` 产出
  `run --standalone --auto --format json --agent dev-autopilot --title dev-<id> "/goal <objective>"`
  （objective ≤ 4000 字符，引用 jobHome 内的 brief）；`createDevAgentRunner()` 负责
  起代理 → 写配置/brief → bwrap → 进程组超时/取消 → 结构化结果（不伪造成功）。
- 策略/Git 加固（验收发现）：`diffFiles`/`diffText` 失败抛错（runner fail-closed）；
  新迁移只允许 `CREATE TABLE/INDEX`、`ALTER TABLE ... ADD COLUMN`；`package.json`
  任何改动直接拒绝；`data`/`logs`/`artifacts` 根路径拦截；git stderr/错误脱敏 remote
  URL 凭据；`selectVerification` 补 70/71 映射。
- Runner/worker（2B1）：默认 agent 仍为 `disabledAgentRunner`（明确失败）；worker 新增可注入
  `agentRunner`。2B2 已把生产默认改为 `realDevAgentRunner`，仍只在 `qqDevEnabled=true` 时执行。
- 测试：`70-dev-sandbox.test.ts`（真实 bwrap：live data/logs、gh/ssh/opencode 不可读；
  jobRepo/jobHome 可写；node_modules 只读；本地代理可达；argv 无受保护路径）、
  `71-dev-agent.test.ts`（代理鉴权/SSE/真实 key 注入/关闭；配置不含真实 key；fake
  opencode 参数/env；超时杀进程组；取消；错误脱敏）、`69-dev-policy.test.ts` 加固用例。
- 2B1 未做（2B2 已完成真实冒烟）：真实 `opencode /goal` 冒烟、judge loop、真实模型调用；
  安全违规检测仍在后续切片。

#### Slice 2B2：真实驱动、真机冒烟与生产接线

状态：**待验收（Slice 2B2 当时记录；后续 Slice 3A/3B 已实现 finalizer 与自动合并）**。

- 真机结论（OpenCode v2.2.5 + bwrap 0.8.0）：`opencode run` 的 `/goal …` **不会激活**
  内置 GoalPlugin（jobHome 内 `opencode.db` 无 goal 表/状态；user message 保存的是字面
  `/goal …` 文本）。因此：
  - 首轮仍按要求发送 `/goal <objective>`；若首轮就产生 commit + 干净工作区，记为
    `mode='prompt'`、`goalRecognized=false`；
  - 未完成/未激活时进入 judge loop：普通 prompt + `--session <id>` 续跑，最多 5 轮；
    每轮以 `git rev-list --count base..HEAD` + `git status --porcelain` 判定；
  - 若未来 OpenCode 版本激活 `/goal`（输出含 goal 事件），同一代码路径记 `mode='goal'`。
- 真实冒烟（mktemp clone，非 live repo；临时 DB 快照凭据）：
  - 主冒烟：`/goal 在 README.md 追加 dev smoke 并 commit` → 真实模型
    `opencode.ai/zen/go/v1 deepseek-v4.1-flash` → 新 commit、clean、exit 0、约 28s；
    `/goal` 未激活（mode=prompt），judge 通过。
  - 强制 fallback 冒烟：首轮后由测试注入 judge 判定“未完成”，真实 `--session` 续跑第 2 轮
    → 同一目标完成，mode=fallback、rounds=2、commit 1、exit 0、约 32s。
  - 证据：`artifacts/implementation/dev-agent-slice2b2/<runId>/smoke/`（日志已脱敏）。
- 生产接线：
  - `workers/dev-worker.ts` 默认 `realDevAgentRunner`（仅在 `qqDevEnabled=true` 时 tick 才执行）；
    `autoMerge` 仍固定 false，成功终态只到 `branch_ready`，不合并/不重启/不 push main。
  - 取消：runner 每秒轮询 DB，`cancelled` 后 abort → bwrap 进程组 `SIGKILL`（测试 < 1.5s，
    远小于 10s）；状态保持 `cancelled`。
  - 超时：`qqDevMaxRuntimeMinutes` 到点 abort/kill，状态 `timed_out`。
  - 沙箱预检失败返回结构化 `sandbox_unavailable`，不伪装成 `opencode_exit_N`。
- 修复 2B1 验收发现：
  - `assertSafeBindSource` 显式拒绝 live 仓库、live `data/`/`logs/`/`artifacts/`、
    `~/.config/gh`、`~/.ssh`、OpenCode config/data/state；只放行 live `node_modules`（ro）。
  - job workspace 默认改到 `os.tmpdir()/drama-tracker-dev`（避免落在 live `data/`）。
  - 配置实际挂载：`<jobHome>/.config/opencode/opencode.json` + `XDG_CONFIG_HOME`，
    不再把 `OPENCODE_CONFIG` 指向未挂载的 `jobRoot/config`。
  - 验收 clone symlink 共享 `node_modules`，生产默认 runner ro 挂同一棵树。
- 未做（当时边界）：GoalPlugin 真实激活（当前 OpenCode 版本不支持 headless `/goal` 命令）；
  安全违规检测、自动合并、finalizer（已由后续 Slice 3A/3B 完成，见下文）。Phase A 不自动上线。

### Slice 3A：可验证身份 + 独立 finalizer 核心 + systemd-run 启动器（本次）

- `services/build-info.ts`：`getBuildCommit()` 先读 `APP_BUILD_COMMIT`，否则
  `git -C <repo> rev-parse HEAD`（按 repo 缓存，失败返回 `null` 不抛错）；
  `resetBuildInfoCacheForTests()`。
- `/api/health` 新增 `build:{commit,startedAt}` 与 `worker:{lastTickAt}`；旧字段与
  `/api/health/ready` 保持不变。`workers/registry.ts` 记录每次 tick 完成时间。
- `services/dev/deploy.ts`：`launchFinalizer()` 用
  `systemd-run --user --collect --no-block --unit=dev-finalize-<id>` 启动
  **绝对路径**的 `scripts/dev-finalizer.mjs`；`--setenv` 显式传
  `XDG_RUNTIME_DIR`/`DBUS_SESSION_BUS_ADDRESS`（存在时）、`HOME`、`PATH`；argv 为数组、
  不经过 shell；runner 可注入，返回 `{ok,unit,argv,error}`。
- `scripts/dev-finalizer.mjs`（纯 ESM，不 import `server/src`）：
  1. `dev_jobs.status`/`artifacts/dev-jobs/<id>/finalizer.json` 幂等检查；
  2. `systemctl --user stop → reset-failed → start`；
  3. 90s / 2s 轮询 `/api/health` + `/api/health/ready`；新代码必须
     `build.commit === merge_sha`；旧代码无 `build.commit` 时接受 `startedAt` 晚于本次启动
     且 `schemaVersion === expected-schema`；
  4. 健康通过 → `git -C repo push origin HEAD:main`（`GIT_TERMINAL_PROMPT=0`，绝对 git）→
     `git ls-remote` 校验远程 SHA → `succeeded`；失败 → `push_failed`，保留 live 新代码；
  5. 健康失败 → 回滚到 `prev_sha` 并复验 → `rolled_back`；回滚失败 → `rollback_failed` +
     `qqDevEnabled='0'`；
  6. 通知只写 `qq_commands.final_reply_text` + `final_reply_state='pending'`，文案无路径/URL；
     日志写 `logs/dev-finalizer-<id>.log` 与 `artifacts/dev-jobs/<id>/finalizer.log`，
     失败原因取 `logs/app.log` 尾部并脱敏。
- 本切片**不接自动合并**：`runner.ts` 的 `autoMerge` 行为不变，`deploy.ts` 只提供可调用能力。
- 测试：`73-dev-health.test.ts`（commit/startedAt/心跳/env 覆盖/缓存/无 git/ready 兼容）、
  `74-dev-finalizer.test.ts`（成功、回滚、回滚失败禁 dev、push 失败保留 live、幂等、
  旧代码无 commit、命令序列、通知 pending、脱敏、启动器 argv）。

### Slice 3B1：Phase B/C 自动合并 + G1 阻断 + 部署中断恢复（本次）

- 自动合并门槛 `runner.decideAutoMerge()`：
  - `qqDevAutoMergeEnabled=false` → 只 `branch_ready`（事件 `auto_merge_disabled`）；
  - Phase B（`qqDevPhaseCEnabled=false`）→ 仅 S/M、无 `db/migrations/**`、无
    `web/src/**`/`public/**`、`policy.branchOnly=false`；否则 `branch_ready` +
    `phase_c_required`；
  - Phase C → 允许 M/L、additive migration、前端产物；`branchOnly` 仍只出分支
    （迁移路径例外，但只能 additive；watchdog 来源自动修复任务在自动上线开启时可改
    `server/src/services/watchdog/**`、`server/src/workers/watchdog-worker.ts`、
    `server/src/routes/watchdog.ts`；其它受保护路径仍只出分支）。
- 合并预检：live `status --porcelain` 为空；`fetch origin main` 后
  `live HEAD = origin/main = base_sha`；分支 tip = `head_sha`；迁移编号不与
  `origin/main` 冲突；`app_settings.devMergeLock` 原子全局锁。
- 合并：`git merge --ff-only auto/<id>`（实际按 `FETCH_HEAD`），记录
  `prev_main_sha`/`merge_sha`，`testing → merging → restarting`；随后只调
  `launchFinalizer()`。启动失败 → `reset --hard prev_main_sha` → `deploy_failed`。
  成功启动 finalizer 后立即 `clearJobLease()`（失败 reset 路径同样清租约），
  确保 `restarting` 不会被 lease 回收。
- lease 回收范围固定为 `provisioning/running/testing/merging`（进程内执行器）；
  `restarting/verifying/pushing/rolling_back` 只由 finalizer marker 扫描与状态机处理。
- `git.ts` 新增 `statusPorcelain`/`revParse`/`remoteHead`/`lsTreeFiles`/`mergeFfOnly`/
  `resetHard`（argv 数组、错误脱敏）。
- G1：`findBlockingDevJob()`，存在 `push_failed`/`rollback_failed`/`deploy_interrupted`
  时新 brief 直接拒绝。
- 恢复：worker 扫描 `restarting/verifying/pushing` 超过 10 分钟的 job，按
  `artifacts/dev-jobs/<id>/finalizer.json` 判定：缺失/pid 消失 → `deploy_interrupted`
  + 通知；`done` 但 DB 未终态 → 只记事件交人工；**不自动重跑 finalizer**。
  这些状态不在 lease 回收集合内，避免 finalizer 仍存活时被当进程丢失重新入队。
- finalizer 加固：新构建（`build.commit === merge_sha`）必须满足 `worker.lastTickAt`
  可解析且 ≤60 秒，null/缺失/陈旧均判 `worker_stale`；仅无 `build.commit` 的旧构建
  （回滚路径）回退 startedAt/schema。另有 `MainPID` 变化 + `NRestarts` 增量 ≤2、
  回滚失败禁 dev 后 `restart` 重载设置（失败则 `stop`）、入参 `merge_sha` 与
  `dev_jobs.merge_sha/head_sha` 交叉校验、stale running marker 可接管。
- 测试：`75-dev-automerge.test.ts`（门槛/预检/锁/合并/启动失败/恢复）、
  `74-dev-finalizer.test.ts`（心跳/MainPID/NRestarts/kill switch/入参校验/marker 接管）、
  `66-dev-jobs.test.ts`（阻断状态）。

### Slice 3B2：真实 systemd/重启/push 冒烟（已完成）

- 修复进程内 `inFlight` 长任务被同进程 tick 的 lease 回收误判：
  `dev-worker.ts` 的 `findExpiredLeaseJobs()` 循环跳过 `inFlight` 中的 job。
- `verify.ts`：`services/dev/**` 的 M 映射补 `70`–`75`；`scripts/dev-finalizer.mjs`
  变更固定为 L（全量套件）。
- 真机冒烟（一次性 user unit + 临时 repo/bare remote/SQLite）已验证 transient unit
  存活、`MainPID` 变化、`NRestarts ≤2`、健康 commit/心跳、push main、回滚与
  kill switch；详见 `verification.md §31`。
- 仍不默认打开 `qqDevAutoMergeEnabled`；Phase B/C 只在真实 canary 通过后逐档开启。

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
