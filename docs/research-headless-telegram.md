# Linux 无头浏览器承载官方 Telegram Web：已选路线依据

调研日期：2026-10-26。只读官方源码与文档，未登录账号、操作既有 Telegram 标签页、下载文件或修改主方案。源码参考 morethanwords/tweb 的 master；本次查询到的头提交为 `e21c5096f1bbd611cd01806f74327b5e4eb64608`。源码能证明实现机制，不能证明官方线上页面与此提交完全相同。

选型更新：用户已确定采用官方 Telegram Web K + Linux 无头 Chromium，不使用 TDLib。本文件是当前接入依据；实施范围与逐片验收以 [主方案](./nas-drama-system-plan.md) 和 [垂直任务](./vertical-delivery-plan.md) 为准。路线确定不等于下述运行测试已通过。

## 已确认事实

1. **Telegram Web K 有可由浏览器完成的二维码与两步验证流程。** `SignQRCard` 调用 `auth.exportLoginToken`，根据令牌绘制 `tg://login?token=...` 二维码并轮询更新，处理跨数据中心 token 导入；成功后设置用户并进入会话，收到 `SESSION_PASSWORD_NEEDED` 则转入密码页。`PasswordCard` 调用密码检查后继续登录。因此服务器无需显示器，但仍需用户在已有 Telegram 客户端扫码，必要时输入两步验证密码。[二维码源码](https://github.com/morethanwords/tweb/blob/master/src/pages/cards/SignQRCard.tsx)、[密码页源码](https://github.com/morethanwords/tweb/blob/master/src/pages/cards/PasswordCard.tsx)

2. **官方 Web 自己带应用身份，直接使用官方 Web 的用户不需要另行申请 API ID。** `config/app.ts` 对官方域名选择 Web 应用自身的 ID / Hash；其它域名使用构建环境提供的参数。由此只能得出“继续运行官方 Web 时，由 Web 客户端处理应用凭据”，不能得出“自建 API 客户端可以复用公开 ID / Hash”。本系统不应提取或复制 Web 的应用凭据作为 TDLib 的配置。[应用配置源码](https://github.com/morethanwords/tweb/blob/master/src/config/app.ts)

3. **不能简单描述为授权只存在 IndexedDB 或 Cookie。** `src/lib/sessionStorage.ts` 名称虽为 sessionStorage，实际上构造 `LocalStorageController` 保存 account1..4 等账号项；`AccountSessionData` 包括用户、DC、auth key、server salt 等信息，`AccountController` 负责读写合并。未启用本地 passcode 时底层走浏览器 localStorage；启用 passcode 时，可加密账号项并转入 IndexedDB 的加密存储。应用状态、消息等另有 IndexedDB 数据库。[会话控制器](https://github.com/morethanwords/tweb/blob/master/src/lib/sessionStorage.ts)、[账号数据结构](https://github.com/morethanwords/tweb/blob/master/src/lib/accounts/types.d.ts)、[localStorage 与加密分流](https://github.com/morethanwords/tweb/blob/master/src/lib/localStorage.ts)、[数据库配置](https://github.com/morethanwords/tweb/blob/master/src/config/databases/state.ts)

4. **Playwright 提供完整持久上下文，并非只能导出 Cookie。** `launchPersistentContext(userDataDir)` 使用磁盘持久化浏览器上下文；官方要求使用独立目录，同一目录不能由多个实例同时打开。`storageState` 是选定存储的快照，IndexedDB 需要显式选择；它不能被当成整份浏览器 profile 的等价备份。支持的快照选项随 Playwright 版本变化，实施时要锁定版本核对。[持久上下文](https://playwright.dev/docs/api/class-browsertype#browser-type-launch-persistent-context)、[storageState](https://playwright.dev/docs/api/class-browsercontext#browser-context-storage-state)

## 已选路线的设计推导：浏览器参与日常执行

- 在 Linux 容器中启动独立的无头 Chromium，使用专用持久化 `userDataDir`；通过管理前端转呈二维码，人工扫码，在需要时提交两步验证输入。浏览器不能在二维码刚被扫后立即退出，应等待已授权状态并读取频道验证。
- 会话保留优先选择整个专用 profile 的持久化卷，避免只保存 Cookie 或遗漏 IndexedDB；普通停机正常关闭浏览器，备份时先停止该 profile 的写入。profile 包含授权能力，不能交给前端下载或作为公开日志。启用 Web 本地 passcode 后，保留 profile 不等于浏览器启动后自动解锁，必须单独验证。
- 后续通过 Telegram Web 的页面或内部管理器扫描与下载，浏览器是日常执行依赖；“无头”是无需桌面显示，并不是扫码后就能移除浏览器。
- 业务库保存任务与库存，完整 Web 授权留在浏览器 profile，不提取授权材料转接其它客户端。专用 profile 位于本地持久化目录，同一时间仅一个受管浏览器写入。
- 使用一个 Web 适配层集中处理资源身份、分页、下载与取消，保留当前脚本经验但不假定内部对象永远可用。官方线上页面可独立更新，因此记录页面可观察指纹和适配器版本，能力失配时暂停来源任务并提示适配更新。
- 浏览器临时下载必须显式保存到应用拥有的 `/downloads`，确认可靠结束、长度及媒体校验后再入库。归档清理只处理本任务暂存，不能删除 profile 的授权存储来清理视频。
- 首版恢复指任务重试：失败当前集从头下载，已完整保存或入库集不重下；不拼接旧 `.part`，不将网页缓存存在当作字节续传保证。扩展字节续传须单独核验资源身份、范围与流量。

运行能力依据：[Chrome 统一无头模式](https://developer.chrome.com/docs/automation-and-testing/headless)、[Playwright 新无头 Chromium](https://playwright.dev/docs/browsers#chromium-new-headless-mode)、[Linux x86-64/arm64 系统要求](https://playwright.dev/docs/intro#system-requirements)。目标镜像与真实账号链路仍需实测。

## 与当前 Windows 脚本的差异与待实测

当前项目复用桌面 Chrome、web-access CDP Proxy、已有用户 profile，依赖 Telegram Web 内部 `appImManager` / 下载管理器和 Service Worker，并通过逐批 base64 把下载数据传回 Node。Linux 服务端需要自己管理浏览器启动、profile、重连、页面就绪与下载落盘，不能把 Windows 路径改成 Linux 路径就宣称已适配。

尚未证明的点包括：无头环境下当前线上页面的初始化与 Service Worker 下载、页面和内部对象变更、容器重建后的授权保持、多 GB 文件完整性、磁盘占用、断网/强制退出恢复、下载字节复用，以及两目标架构的浏览器发行包与运行表现。浏览器本身支持 headless，不能替代这些链路验证。

## 最小端到端验收：仅定义，尚未执行

| 场景 | 从用户入口到真实结果的验收 | 必留证据 |
| --- | --- | --- |
| 首次授权 | Linux 空白专用 profile → 管理前端二维码 → 人工扫码 → 如有 2FA 则完成密码输入 → 页面确认已登录并能读取指定测试频道 | 镜像/浏览器版本、架构、脱敏状态轨迹、频道读取结果；不得保存可用 token 或密码 |
| 持久化重建 | 正常关闭浏览器与容器 → 保留同一 profile 卷 → 重建容器 → 自动确认相同账号并读取频道；另测强制终止 | profile 挂载映射、启动日志、登录状态、用户与频道标识；本地 passcode 若开启另测解锁 |
| 单集下载入库 | 管理界面选择已知源哈希的允许保存测试视频 → 无头 Web 下载 → 显式保存应用暂存 → 校验 → NAS 发布 → 数据库存档 → 浏览器显示已入库；完整暂存不随上下文关闭而丢失 | 文件长度、SHA-256、任务与资源行、NAS 正式文件；仅页面出现下载图标不算完成；另验代表实际单集体积的大文件与资源占用 |
| 恢复与重复 | 下载中断网/重启 → 确认旧流与写入者停止 → 新暂存从头重试当前集 → 核对最终哈希 → 再次扫描无重复下载；NAS 离线保留完整暂存，恢复后归档 | 文件与数据库对账、尝试归属、旧写入停止；字节续传不属于首版通过项 |

上述链路应在原生 `linux/amd64` 与 `linux/arm64` 分别留证；只完成首次二维码登录，不足以将“Linux NAS 追剧系统可用”标记验收通过。
