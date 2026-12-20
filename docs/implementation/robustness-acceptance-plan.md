# 健壮性修复的验收计划（2026-10-27）

> **历史说明（2026-12-20）**：以下为 2026-10-27 首轮验收计划；其中 `tools/qq-acceptance.mjs` 当前仓库未包含，相关命令仅作历史记录。现行测试与部署说明见 README、`verification.md` 最新条目。

对应评审：`docs/implementation/robustness-review.md`。
验收者必须独立于实现者；只依据原始命令输出与 artifacts 判定，不引用实现者的自述。

## 0. 验收前置

1. 三个包全部声明完成，且实现 agent 已停止写入。
2. 记录静止闸门：连续 60s 内 `server/**`、`web/src/**`、`docs/**` 无写入，且没有正在运行的 `node --test` / `tsc` / `vite` 进程。
3. 记录基线：验收开始时对 `server/src`、`web/src` 计算文件数与总 SHA-256；验收结束时复算，确认验收过程未改动源码。

## 1. 命令级验收（串行执行，不得并行）

| 命令 | 通过标准 |
| --- | --- |
| `npm test` | exit 0，0 失败；记录用例总数 |
| `npx tsc -p tsconfig.json --noEmit` | exit 0 |
| `npm run build:web` | exit 0，产物包含只读「系统告警」状态与 `awaiting_manual` 筛选文案 |
| `node scripts/e2e-controlled.mjs` | 9/9 片通过，0 failed / 0 blocked |
| `node tools/qq-acceptance.mjs` | 全部通过；若断言因 ADR 0004 变更，必须由 Lead 明确豁免并记录原因，不得由实现方自行改断言 |
| `node tools/qq-llm-acceptance.mjs` | 全部通过 |

## 2. 包一验收（漏集治理）

故障注入，全部使用临时数据目录与 mock 来源：

| # | 注入 | 期望 |
| --- | --- | --- |
| P1-1 | 同一来源挂两个订阅，交替 tick | 两个订阅各自都能看到该页全部候选；无互相吞没 |
| P1-2 | 回补位落后 3 页 | 按页推进，不回退；最新位扫描不改变回补位 |
| P1-3 | `fromLatest` 扫描 | 回补位不变 |
| P1-4 | 任务失败三次 | 按退避重建；超过 hard cap 转 `awaiting_manual`，事件 `task.awaiting_manual` 存在 |
| P1-5 | 每日对账，资源晚于首次扫描出现 | 差集建任务，事件 `reconcile.gap_found` 存在；重复对账不重复建 |
| P1-6 | `waiting_network` 超过 3 天 | 转 `awaiting_manual` |

## 3. 包二验收（无人值守）

| # | 注入 | 期望 |
| --- | --- | --- |
| P2-1 | 注入式 fake QQ transport，存在最近 7 天有交互的群 | P0 立即发送到这些群；P1 只在汇总时发送；同类 1 小时内只发 1 条 |
| P2-2 | 最近 7 天没有任何交互群 | 告警标记为跳过，不无限重试，网页/审计可查 |
| P2-3 | 首次主动消息失败后恢复；或主动消息配额耗尽 | pending 落盘并退避补发，且不重复补发已成功的 |
| P2-4 | 两个进程共用同一数据目录 | 第二个启动失败，事件 `instance.lock_conflict`，P0 告警 |
| P2-5 | 锁持有者停止心跳或进程被强杀 | 同主机 PID 已死可立即接管；跨主机等 TTL |
| P2-6 | 造过期事件/指令/尝试记录 | 按 30/90/180 天清理；未过期数据保留 |
| P2-7 | 全部告警/审计/日志输出 | 不含数据目录绝对路径、URL、AppSecret/API Key |

## 4. 包三验收（QQ 触发）

全部使用注入式 fake transport 与 fake LLM，断言零真实网络调用：

| # | 注入 | 期望 |
| --- | --- | --- |
| P3-1 | 一条 watch 指令 | 立即 ack；后台完成且最终回复恰好 1 条 |
| P3-2 | 同一 message_id 重投 | 最终回复不重复 |
| P3-3 | msg_id 过期 | 仍通过主动消息送达最终结果 |
| P3-4 | 网关断连 / 半开连接 | 能在阈值内识别、重连；`qq.gateway_disconnected` / `qq.gateway_recovered` 成对出现 |
| P3-5 | 0 命中资源 | `dramas` / `subscriptions` / `download_tasks` 行数守恒 |
| P3-6 | 同群并发三条指令 | 串行执行（时间戳或互斥断言） |
| P3-7 | LLM 500 / 非 JSON | 规则回退生效；回复无技术术语、无密钥、无 URL |

## 5. 判定

- 任一包存在失败项：不通过，退回该包实现方并列出具体缺口。
- 全部通过但真实平台未验证：结论为「受控 E2E 通过」，真实 QQ 平台、真实扫码、Docker/NAS/双架构仍记「待验收」。
- 证据落盘：`artifacts/lead-acceptance/<runId>/`，含命令原始输出、断言计数、DB 只读断言、截图（如涉及 UI）。
