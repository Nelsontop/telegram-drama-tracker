# 下载任务「重试失败」根因分析（任务 #170 / #171，2026-12-05）

> 本文是 RCA + 修复契约，由 Lead 依据生产 `data/app.db`（`download_tasks` / `task_attempts` / `events`）与 `logs/app.log` 还原。
> 目标不是把 #170/#171 重跑一遍，而是让这一**类**（重启窗口认领、自回收、旧 owner 写回）不再产生失败。

## 1. 现象

用户观察：任务 #170、#171 反复「重试失败」，长期停在「稍后重试」，下载不推进。

生产事实（2026-12-05，UTC；本地时间为 +08:00）：

| 时间 | 事实 |
| --- | --- |
| 07:57:08 | #170 被 `worker-139107-mxa1vmah` 认领，`generation=1`、`attempts=1`；长时间 0 字节 |
| 08:04–08:09 | 该进程请求日志出现 **33s / 53s / 63s / 70s** 的事件循环停顿 |
| 08:08:21 | **同一进程**的 tick 跑 `reclaimExpiredLeases`，把正在下载的 #170 改回 `retry_scheduled`（`recovery_retries=1`），并删掉其暂存目录 |
| 08:09:31 | 仍在跑的旧 attempt 以**同一 generation** 写回 `verifying`，随后 `stat` 暂存文件失败 → `staging_missing`，`hard_failures=1` |
| 08:11:46 | 进程重启（pid 242667），`startWorkerLoop()` 先于 `restoreTelegramSessionOnStartup()` 启动 |
| 08:11:49 / 08:11:52 / 08:12:01 | 连续认领 #168 / #170 / #171，三条都在 0.3s 内以 `not_connected`（Telegram 尚未授权）失败 |
| 08:12:02.955–08:12:03.332 | `promoteWaitingTasks` 读到 `adapter.status()==='ready'`，把三条翻回 `retry_scheduled` |
| 08:12:03.416 | 事件「服务重启后已自动恢复 Telegram 会话」——比上面晚了 0.5–1.8 秒 |

终态：#170 `attempts=2 / hard_failures=1`，#171 `attempts=1`，两条 `state=retry_scheduled`、`next_retry_at=NULL`，排在 #168（2.3GB、单下载车道）后面。

同类形态不是第一次：2026-11-08 02:07–03:42 出现过 5 轮 `downloading → waiting_auth` 连续翻车（#100–#103），同样是「进程刚起、授权未就绪」窗口。

## 2. 根因（三条，互相放大）

### R1 自回收：回收扫描不看租约是不是自己的

`downloadTick` 每个 tick 都跑 `reclaimExpiredLeases`，而 `expiredLeaseTasks` 只按 `lease_expires_at < now` 选行，不看 `lease_owner` 是不是本进程。
事件循环被拖住 >60s 时，本进程 10s 一次的 keep-alive 没能续租，于是**下一个 tick 把自己正在下载的任务判成「死掉的执行者」**：改回 `retry_scheduled`、关掉 attempt 行、删掉暂存目录。下载其实还在跑。

### R2 缺 fencing：回收不推进 `generation`

`transitionTask` 用 `WHERE generation = ?` 做守卫，但 `requeueExpiredLeases` 回收时**不推进** generation。
于是旧 owner 手里那份 `TaskRow`（generation 仍相等）可以继续写：把已回收的行改回 `verifying`，再因为暂存目录已被 R1 删掉而报 `staging_missing`，凭空烧掉一次 `hard_failures`。

### R3 认领不看授权：启动窗口必然失败

`startWorkerLoop()` 在 `restoreTelegramSessionOnStartup()` 之前启动，`claimNextTask` 不检查适配器是否已授权。
每次重启的头 10–20 秒里，任何 `queued` 或到期的 `retry_scheduled` 都会被认领并立刻 `not_connected` 失败：白白 +1 `attempts`、写一条失败事件、把任务翻进 `waiting_auth`，再被 `promoteWaitingTasks` 翻回来，形成启动噪音与虚假尝试记录。

## 3. 修复契约

### 3.1 认领门禁（R3）

- 新增 `server/src/services/download-gate.ts`：`downloadReadiness()`（`adapter.status().state === 'ready'` 才算就绪，adapter 抛错/超时均视为未就绪，结果短 TTL 缓存）、`hasRunnableDownloadTask()`（空闲时不做任何适配器探测）、`parkTasksBlockedByAuth()`（把可运行任务落到 `waiting_auth`，**不动**任何尝试/失败计数）。
- `downloadTick` 在认领前过门禁：未就绪 → 只登记状态、不认领、不产生 attempt 行。
- `index.ts`：`restoreTelegramSessionOnStartup()` 前移到 `startWorkerLoop()` 之前（仍不 await，HTTP 监听顺序不变）。

### 3.2 租约不变量（R1 + R2）

- `expiredLeaseTasks(now, { excludeOwner })`：回收扫描排除本进程 owner。
- `requeueExpiredLeases(now, { owner })`：回收时 `generation + 1`（fencing token），旧 owner 的任何后续写入都会被 `WHERE generation=?` 拒绝；超过恢复上限转 `failed(lease_expired)` 的那一跳同样推进 generation。
- `reconcile.reclaimExpiredLeases` 自行从 `getRuntime().workerLeaseOwner` 解析 owner（runtime 未初始化时按 null，保持既有单测可用）。
- `runtime.workerLeaseOwner` 改为 `worker-<pid>-<8 位随机十六进制>`：R1 的「排除自己」依赖 owner 跨进程唯一，PID 复用 + 同毫秒会让新进程永久跳过前任的死任务。
- `cancelTask` / `retryTask` 也是「接管」：同为 `generation + 1`，否则被 SIGSTOP 的旧 owner 能在用户取消/手动重试之后把行写回 `verifying`（与 #170 同一类缺口）。

### 3.3 明确不变

- 单下载车道（同一时刻只跑一条重媒体作业）不变；#170/#171 排在 #168 后面是**设计行为**，不是 bug。
- `attempts` 仍是总认领计数；`network_retries` / `recovery_retries` / `hard_failures` 三套预算语义不变。
- 认领门禁不改变 `retryTask` / `cancelTask` / `DELETE /api/tasks/:id` 的状态词汇（`91-task-status-vocabulary` 继续生效）。

## 4. 回归测试

| 文件 | 钉住的不变量 |
| --- | --- |
| `server/test/113-download-claim-gate.test.ts` | 授权未就绪时不认领、不产生 `task_attempts`、不调用 adapter.download；任务落 `waiting_auth`；授权恢复后同一 tick 链能走到 `completed`；空闲时不探测适配器；`status()` 抛错/超时按未就绪处理 |
| `server/test/114-lease-fencing.test.ts` | 本进程 owner 的过期租约不被回收；他人租约照常回收且 `generation` 精确 +1；旧 generation 的 `transitionTask` 返回 null（回收 / `failed` 终态 / 用户取消 / 手动重试四个接管点）；`reclaimExpiredLeases` 正确解析 runtime owner；owner 带随机熵且 32 次初始化不重复 |

## 5. 复现判据（事故回放）

在旧代码上，下列最小场景必须全部「红」：

1. 适配器 `disconnected` + 一条 `queued` 任务 + `downloadTick()` → 任务被认领、`attempts` +1、立刻 `not_connected`。
2. `state='downloading'`、owner = 当前进程、租约已过期 → `reclaimExpiredLeases()` 把行改回 `retry_scheduled` 并删暂存。
3. 承接 2，用旧 generation 的 `TaskRow` 调 `transitionTask({state:'verifying'})` → 写入成功（应被拒绝）。

修复后三条都必须「绿」。

## 6. 后续观察（不在本次切片）

- 事件循环为什么会被拖住 60s+（08:04–08:09 的停顿来源）尚未定位；本次修复让「停顿」不再升级成「任务被回收 + 虚假硬失败」，但停顿本身仍需单独排查。
- `waiting_auth` 不在可取消状态集合内，用户要把被授权阻塞的任务取消，得先手动重试回 `queued`；若体验上不可接受，另行收紧状态词汇。

## 7. 追加：真正的「消息不可读」根因与两层补救（2026-12-05 18:32–18:49 线上验证）

前面 §2 的三条（自回收、缺 fencing、认领不看授权）解释的是「重试失败」的第一层噪声；
把队列跑起来之后暴露出第二层、也是用户最终看到的失败：

**大文件下载结束后，Web K 页面的消息解析会失效**——
`getMessageByPeer` 对任何 mid 恒返回 undefined，`getHistory` 只回 100 个 mid 不回消息体，
按 `#@频道/mid` 跳转也拉不回来；而**进程重启或页面 reload 后同一批消息立刻可读**
（09:41、10:20、18:38 三次重启后都恢复）。

线上证据（本地时间）：

| 时间 | 事实 |
| --- | --- |
| 18:32:38 | #171（2.2 GB）入库完成，#172 立刻认领并 `attachment_unavailable`（链接强制加载 15s 超时） |
| 18:32:53 / 18:33:09 / 18:33:25 | #172/#173/#174 连续 3 次同错 → 熔断器打开，暂停认领 10 分钟，#175 起未被认领（设计生效） |
| 18:38:46 | 部署 `7e7bb10`（页面 reload 补救）后重启，#172 重新认领并完整下载 2.23 GB |
| 18:49:18 | #173 认领后同样 `message_not_loaded`，链接加载 15s 超时 |
| **18:49:23** | 事件 `来源消息不可读：页面已重载并恢复消息解析`（reload 约 5s）→ `目标消息在页面重载后重试解析` |
| 18:49:29 | #173 进入 `downloading`（4.0 GB），不再消耗硬失败 |

修复结构（按代价从低到高，最多各一次，绝不循环）：

1. `message_not_loaded`：查找失败不再冒充 `attachment_unavailable`；
2. 按 `#@频道/mid` 强制加载并重试（15s 预算）；
3. 仍失败 → `page.reload()` + 等 `readWebCapabilities.hasManagers` 就绪（30s 上限）→ 再解析一次；
4. 仍失败才回落 `attachment_unavailable`（fatal），并受 §6 的 60s/300s 退避与 3 次熔断保护。

代价与边界：每次「下载完成后的第一个任务」会多花 5–20s（链接加载超时 + reload）；
reload 期间不写目标文件（发生在 `mkdir/open` 之前）；数字 peer / bot 来源没有可拼的
链接，保持原有失败语义。
