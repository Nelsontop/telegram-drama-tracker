# 自动值守：异常检测自动建开发任务，并以观察窗口验收

## Context

NAS 上的追剧服务要求无人值守：下载、扫描、QQ 回复、对账都可能出问题，但人不会一直盯着。
现有能力分成两半：

- `services/incident.ts` / `alerts.ts` 能上报未捕获异常并投递 P0/P1 告警，但没有周期巡检；
- `dev_jobs` / `dev-worker` / `runVerification` / finalizer 能在隔离 clone 里修复、测试、合并、重启，
  但入口只有 QQ 群主和网页手动创建。

缺的是「发现异常 → 自动建修复任务 → 修完确认异常真的消失」这条闭环。直接把所有异常都交给
agent 会带来三个风险：瞬时抖动被当成缺陷、网络/代理/存储这类基础设施故障被错误地“修代码”、
agent 通过关闭检测来让异常消失。

## Decision

1. 常驻检测放在应用进程的 worker tick 内（实例锁持有进程），不引入外部 cron/DSH 定时任务。
   默认关闭，管理员开启。
2. 规则只做只读采集与纯函数评估，输出稳定 `fingerprint`；异常单 `ops_incidents` 按 fingerprint
   去重、累计、保存脱敏证据。
3. 自动修复是第二道开关（且要求 `qqDevEnabled`）。只有规则声明 `autoFixable=true`、连续两轮命中、
   无活跃/阻断任务、未静音、未尝试过、全局冷却和每日上限都通过时，才创建一条
   `dev_jobs(group_openid='watchdog')`。
4. 网络/代理/出网/存储/授权类故障只告警并升级人工；自动修复只针对代码类信号。
5. 验收分两层：开发任务自身的确定性测试/部署验收（既有流水线）+ 值守的 settle 观察窗口。
   `succeeded` 后进入 `observing`，窗口内同一 fingerprint 不再出现才 `resolved(fix_verified)`；
   复发立即 `escalated`。`branch_ready`/`push_failed` 一律升级人工，绝不冒充修复完成。
6. `services/watchdog/**`、`workers/watchdog-worker.ts`、`routes/watchdog.ts`、
   `workers/registry.ts` 加入 dev-agent 保护路径，默认只能出分支；agent 不能通过关闭检测或摘掉 tick
   来“修复”异常。唯一例外：`dev_jobs` 中 `group_openid='watchdog'`、`requester_role='system'`、
   `source_message_id` 以 `watchdog:` 开头的值守自动修复任务，在 `qqDevAutoMergeEnabled=true`
   且 `qqDevPhaseCEnabled=true`（Phase C）时，验收通过后可以自动合并
   `services/watchdog/**`、`workers/watchdog-worker.ts`、`routes/watchdog.ts` 三个 watchdog
   专属面；`workers/registry.ts`、`services/dev/**`、`services/qq/**`、auth、settings、依赖、
   迁移等其它受保护路径仍 `branch_only`。
7. 证据/brief/告警只含计数、状态、错误码和样本 id；不写路径、凭据、消息正文。

## Consequences

- 默认 `qqDevAutoMergeEnabled=false` 时，自动修复通常停在 `branch_ready`，值守会升级人工；
  要真正闭环上线，仍需按既有 Phase B/C 门槛开启自动合并。
- 相关异常可能产生多条 fingerprint，由单活跃任务、全局冷却和每日上限兜底；一期不做跨
  fingerprint 合并。
- 检测规则和阈值本身是受保护代码：非 watchdog 来源任务调整它们仍需人工合并；watchdog 来源
  自动修复任务仅在 Phase C + 自动上线开启且验收通过时例外。不得为了让报警消失而放宽检测。
- P0 异常的升级/复发告警保持 P0（实时），不会被降级进每日汇总。
- 瞬时异常会在连续两次扫描后才建任务；排队中的任务若异常自愈会被取消，避免浪费 agent 时间。
