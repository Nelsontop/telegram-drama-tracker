# Docker 双架构与 NAS 入库可行性调研

日期：2026-10-26。范围：官方文档、上游源码、当前 `archive.mjs` 阅读及本机只读能力检查。本文没有执行镜像构建、容器启动、共享目录访问、挂载操作、真实视频归档或故障注入；下文验收均是实施阶段的待执行步骤。

选型更新：接入采用官方 Web + 无头 Chromium；依赖矩阵与下载源管理已同步为浏览器路线，旧原生客户端依赖不再适用。

任务片映射见 [垂直任务计划](./vertical-delivery-plan.md)：VS01 初始化存储、VS04 手动单集闭环、VS06 下载与任务恢复、VS07 NAS 故障恢复、VS08 旧状态迁移、VS09 备份升级与双架构原生交付。

## 1. 结论和对原方案的必要修正

1. 多架构镜像方案可行，但上游预构建包存在不等于本项目已经通过双架构验证；QEMU 构建与冒烟不能替代 ARM64 原生运行验收。
2. 首版建议固定 Node 24 系列、Debian/glibc 基础镜像、Playwright 与 Chromium 实际版本，锁定每架构镜像 digest。官方远端 Web 仍可更新，需要记录可观察页面指纹和适配器版本，镜像锁定不能冻结远端页面。
3. NAS “网络中断”和“宿主卸载后重新挂载”是不同故障。前者可能由既有挂载自行重连；后者在 Docker 默认私有传播下不能承诺容器自动看到新挂载。首版保守恢复流程为停止归档、修复宿主挂载、重建应用容器、重新验身份、执行对账后恢复。
4. sentinel 标识文件只提供目录身份线索，不能单独证明实时可写、连接正常或之后不会切换挂载。必须联合部署合同、实际 I/O 探针与错误后置核验，不能写“检查通过就绝不误写”。
5. 现有 `stat → rename` 存在检查与使用之间的竞争窗口。Node 普通 rename 没有防覆盖参数；必须先确定目标卷支持的发布原语。优先验证目标卷内硬链接发布；不支持时评估原生 `renameat2(RENAME_NOREPLACE)`；二者都不能满足时，自动入库应阻止并保留暂存，不静默退化成覆盖式 rename。
6. NFS hard 挂载可无限重试 I/O；应用 Promise 超时不能证明内核操作停止。归档执行应隔离、熔断，并阻止旧执行仍存活时重新认领同一任务。
7. SHA-256 校验一致证明本次读到的字节相同，不证明 NAS 断电后一定持久，也不构成文件系统与 SQLite 的原子事务。发布结果不确定时进入对账，不能直接删除暂存。

以上为设计建议；其依据与边界见后续问题卡。

## 2. R-NAS-01：双架构与依赖矩阵

**已确认事实。** Docker 多平台镜像通过 manifest list 选择架构；构建策略包括 QEMU、多原生节点和交叉编译。仿真会影响性能，不能将仿真吞吐作为硬件基准。[Docker 多平台构建](https://docs.docker.com/build/building/multi-platform/)

Playwright 官方系统要求包含受支持 Debian/Ubuntu 的 x86-64 与 arm64；可通过 Chromium channel 使用新的统一无头模式。持久化上下文由独立 userDataDir 承载，同一目录不能启动多个浏览器实例。[系统要求](https://playwright.dev/docs/intro#system-requirements)、[新无头模式](https://playwright.dev/docs/browsers#chromium-new-headless-mode)、[持久上下文](https://playwright.dev/docs/api/class-browsertype#browser-type-launch-persistent-context)

**建议。** 首版维护一条受支持 Linux glibc 发行线；两个目标架构分别安装对应 Chromium 与系统依赖，再组合镜像清单，不复制 Windows/amd64 的浏览器包到 ARM64。上线记录 Node、libc、Playwright、Chromium、适配器版本与镜像每架构 digest。浏览器能力声明不替代真实 Telegram 与目标 NAS 验收。

**仍待实测。** 锁定版本可否安装、非 root 无桌面启动、Service Worker 与视频下载、专用 profile 重建保持授权、大文件内存/吞吐；ARM NAS 内核与权限差异。

**端对端验收。** 在原生 amd64 和原生 ARM64 Linux 各从干净持久化目录部署同一发行版本，浏览器完成管理员初始化与连接诊断；验证进程架构、依赖实际版本、页面访问、配置重启保存。Telegram 授权与单集下载按接入任务片继续验证。证据至少含宿主架构、镜像 digest、脱敏版本诊断、页面截图、重启前后数据库断言。两架构分别标记通过；只有仿真结果时不得勾选原生通过。

**阻塞任务片。** VS01、VS04、VS09。

## 3. R-NAS-02：挂载失联、重挂载与目录身份

**已确认事实。** Docker bind 默认 `rprivate`，传播设置只有 Linux bind 可配置；Docker Desktop 不支持这套挂载传播。默认 `--mount` 在源不存在时报错，`-v` 会创建目录；Compose 短语法也会创建源目录，可用长语法 `create_host_path: false` 禁止。[Docker bind mounts](https://docs.docker.com/engine/storage/bind-mounts/)、[Compose volumes](https://docs.docker.com/reference/compose-file/services/#volumes)

**建议的首版部署合同。**

- `/config`、`/browser-profile` 放在运行宿主本地持久化文件系统。媒体共享由宿主管理，应用不挂载、不保存 SMB 口令、不修改挂载传播。
- 宿主应先挂载再启动容器；部署使用显式绝对路径并禁止自动创建不存在的媒体源目录。挂载下层空目录对应用 UID 不可写，作为误写的第二层保护，需在实际 NAS ACL 上验证。
- 初始化给媒体根目录建立随机存储标识，应用仅在首次明确初始化时创建；日常缺失时绝不自动重建。诊断结合标识、可观察挂载信息、真实写入并读取的临时探针。
- 探针通过仅代表当时观测。连续 I/O 仍须处理权限变化、空间耗尽、连接中断和挂载切换；不可据 sentinel 推断 NAS 在线。
- 宿主重挂载后要求重建容器再确认，不默认 `rslave` 已能解决。若未来支持热重挂载，另建可验收的宿主传播配置契约。

这些策略是基于上述传播语义的保守工程方案，不能完全消除检查后环境变化；应用仅承诺在已验收的稳定挂载合同下运行。

**端对端验收。** 使用专用测试共享和独立容器，不在生产视频目录故障注入：从设置页验证目录并提交归档；分别测试启动前共享未挂载、运行中网络中断、宿主卸载、重挂载到错误共享、恢复正确共享。检查 UI 报告等待/不可用，源暂存仍在、下层本地目录未生成媒体文件、数据库无成功记录。宿主恢复后重建容器，确认存储标识并对账，只生成一个最终文件。证据保存宿主与容器挂载信息、错误时间线、下层目录清单、文件哈希和任务记录。

**阻塞任务片。** VS01、VS04、VS07。

## 4. R-NAS-03：真正的防覆盖发布

**已确认事实。** Linux rename 会原子替换既有目标；`renameat2(RENAME_NOREPLACE)` 才表达目标存在即失败，且依赖内核/文件系统支持。Node `fsPromises.rename` 仅有两个路径参数；`copyFile` 默认覆盖，`COPYFILE_EXCL` 可拒绝既有目标，但文档不保证复制的原子性。[rename(2)](https://man7.org/linux/man-pages/man2/rename.2.html)、[Node fs](https://nodejs.org/api/fs.html#fspromisesrenameoldpath-newpath)、[Node copyFile](https://nodejs.org/api/fs.html#fspromisescopyfilesrc-dest-mode)

link 不覆盖既有目标，不能跨文件系统；NFS 可能出现服务器已执行而客户端收到失败，因此也必须核验结果。[link(2)](https://man7.org/linux/man-pages/man2/link.2.html)

**建议。** 发布能力在初始化时用随机测试文件探测，结果绑定存储配置，升级/更换挂载后重新验证：

1. 完整下载源先显式保存到应用拥有的 `/downloads`，不直接移动或删除 profile 内部缓存；浏览器上下文关闭不能使已认领的完整源丢失。再复制到目标卷独占临时文件，执行大小及 SHA-256 校验，发布与业务提交后清理本任务暂存。
2. 若目标卷支持并通过竞争验收，使用 `fs.link(已校验的目标临时文件, 最终路径)` 发布，再清理目标临时名。这一内部发布步骤与 P1 的“保留下载副本并以硬链接整理媒体库”是不同产品功能。
3. 无 link 支持时，只有实际引入并验证 `renameat2(RENAME_NOREPLACE)` 适配后才启用其路径；Node 标准 rename 不能代替。CIFS 支持情况仍受客户端内核与服务端影响，不由协议名字推断。
4. 两种方法均不满足则显示“目标不支持安全自动发布”，保留源文件。`copyFile(EXCL)` 不能当作最终文件一次出现且完整的替代方案；最终路径直接 `open('wx')` 后写入同样会暴露半文件。
5. 任务串行和数据库锁防止本应用重复执行，不能替代对其它进程写入的文件系统防覆盖。

当前 `archive.mjs` 的发布前 stat 检查后仍调用普通 rename，在多个写入者时不能满足“永不覆盖”的目标；需要在后续入库任务片改造，本轮未修改。

**端对端验收。** 从任务页发起一集归档，在校验后、发布前的受控暂停点，由测试写入者创建同名不同内容文件；恢复执行。预期已有目标字节和哈希不变、源保留、任务报冲突。另测同名同内容、无目标、两个并发任务、跨文件系统、目标不支持 link、防覆盖 API 返回不确定结果；目录观察证明最终文件未出现部分内容。对本机卷、目标 SMB、目标 NFS 分别记录通过结果，不相互推定。

**阻塞任务片。** VS04、VS07；未证明防覆盖前不得启用自动清理源文件。

## 5. R-NAS-04：I/O 挂起、容量与运行权限

**已确认事实。** NFS 默认 hard 模式会无限重试请求；soft 超时存在数据完整性代价，不能为 UI 响应随意改为 soft。[nfs(5)](https://man7.org/linux/man-pages/man5/nfs.5.html)

Node 提供 statfs 可观察文件系统可用块；文件预检查与实际写入间仍可能变化，且排他标志在网络文件系统上的效果存在限制。[Node 24 fs](https://nodejs.org/docs/latest-v24.x/api/fs.html#fspromisesstatfspath-options)、[Node 文件打开标志](https://nodejs.org/api/fs.html#file-system-flags)

**建议。** 容量检查是预警而非空间预留：估算本地剩余下载与目标复制开销、设置余量；仍处理 ENOSPC/EDQUOT/EACCES/EROFS。使用实际容器 UID/GID 做专用测试文件的创建、读回、同步和删除，不仅调用 access。宿主负责 ACL，不让应用启动时递归 chown 全库。

存储探针、哈希和归档 I/O 与 API 控制路径隔离。可采用同容器受控子进程而非额外微服务，限制一次一个归档执行，主进程记录心跳并熔断；超时不能视作子操作已取消。旧执行未确认退出或结果未知时，禁止按租约过期另开一个写入者。长期内核阻塞的具体恢复交由宿主处置，不能承诺应用定时器一定强制终止。

**端对端验收。** 在测试 NAS 注入不可达、只读、权限撤回、用户配额/磁盘耗尽；前端能继续查看本地状态、任务进入明确异常、没有失控重试或新子进程堆积。恢复后先核查旧执行结束，再对账续入库。容量不足与权限不足各产生可读原因，源文件不删除。记录 API 响应时间、执行 PID/任务租约、重试次数、最终文件哈希及源保留证据。

**阻塞任务片。** VS01、VS04、VS06、VS07。

## 6. R-NAS-05：校验、持久化与崩溃对账

**已确认事实。** 文件 fsync 本身不保证父目录条目已经持久化，需要同步目录；远端行为还依赖服务端承诺。rename 在 NFS 的错误返回也不能证明操作未发生。[fsync(2)](https://man7.org/linux/man-pages/man2/fsync.2.html)、[rename 的 NFS 限制](https://man7.org/linux/man-pages/man2/rename.2.html#BUGS)

**建议。** 目标临时文件校验后同步，再发布；按能力同步目录。首版只承诺经过已验证路径的校验与崩溃恢复，不宣称所有 NAS 断电零丢失。保留任务期望哈希、临时路径、最终路径和发布意图，按事实对账：

| 崩溃点 | 恢复行为 |
| --- | --- |
| 复制未完成 | 源保留；只处理本任务拥有的临时文件，不触碰其它文件 |
| 校验后未发布 | 重核临时文件与发布条件，继续发布 |
| 发布成功但 DB 未更新 | 校验最终路径并认领，补写 DB，不重新下载 |
| DB 成功但暂存未清理 | 再核最终文件后清理本任务暂存，不重复发布 |
| 返回错误但远端可能已执行 | 标记结果未知，核验最终文件和哈希后决定认领或冲突 |
| 最终路径缺失或哈希变化 | 不报完成；保留可用源，进入修复/待核对 |

**端对端验收。** 在上述每个受控点强制结束测试应用，重启后从 UI 查看恢复结果；每次断言只有一个有效最终文件、DB 唯一关联、源清理时机正确、无重复下载。使用两个同大小不同内容文件证明不能只依赖字节数。断电持久性需独立 NAS 实测，容器 kill 测试不替代断电测试。

**阻塞任务片。** VS04、VS06、VS07、VS08、VS09。

## 7. 本机可验证性与交付证据

只读检查确认本机 OS 架构为 X64，`Get-Command docker` 未找到 PATH 内 Docker CLI；发现 wsl.exe，但 `wsl --status` 输出编码异常，未据此判定运行可用。本轮未安装或启动任何容器运行时。没有获得 ARM64 原生节点、测试 SMB/NFS 和 NAS 管理权限，因此相关运行项统一为“待实测”，不记为失败或通过。

每个关联垂直片的证据包应包含：版本与架构、前端入口和截图、API/任务关联 ID、脱敏数据库前后断言、文件列表/大小/SHA-256、故障注入时间点、恢复后断言、执行命令/环境说明、结果（通过/失败/阻塞）及未覆盖范围。无需截图的机器断言不能由肉眼 UI 显示代替；反之数据库正确也不代表用户操作已验收。

发行阻断条件：任一承诺架构没有原生验证；目标存储未通过防覆盖发布；NAS 异常会误写下层目录或删除源；发布结果未知时仍报告成功；未完成一次崩溃恢复与备份恢复端到端验收。

## 8. Windows UNC / SMB 媒体目录支持（2026-10-27 实测）

### 结论

Windows 下把媒体目录指向 SMB 网络共享（UNC，如 `\\jingqi-nas\影视\电视剧`）**可用**：目录可达/可写/可读，`archive.ts` 的 `path.resolve(mediaDir)` + `path.join(mediaDir, relative)` + `path.relative` 逃逸检查在 UNC 下行为正确；`setup.ts` / `settings.ts` 的 `normalizeDirectory`（`path.isAbsolute ? path.normalize : path.resolve`）不会把 UNC 改成盘符相对路径，**无需改生产路径逻辑**。本次唯一代码修复是存储探针的剩余空间读取。

### 边界（硬约束）

- **只允许媒体目录在网络上**。业务库 `app.db`（SQLite/WAL）、浏览器 profile、下载暂存 `downloadsDir` 必须留在本地磁盘：WAL 在 SMB/NFS 上不可靠，暂存阶段是大量顺序写入，走网络盘会拖慢并放大断连风险。
- 媒体目录根必须有 `.drama-storage-id`，且与 `settings.mediaIdentityLabel` 一致；不一致时界面显示“目录标识不匹配”，归档会被 `probeStorage` 拒绝并转 `waiting_storage`（不创建本地回退目录、不误写）。
- 剩余空间：旧实现用 `fs.stat().bsize/blocks`，Windows/SMB 上拿不到 → 显示“—”。已改为优先 `fs.statfs`（`bavail × bsize`，Node 24 支持），失败返回 `null`（界面显示未知，而非误导性的 0）。本机实测 UNC 可用空间 ≈ 3.01 TB / 总容量 ≈ 8.0 TB（1024 字节块）。
- SMB 延迟/断连：归档期网络抖动会让任务停在 `waiting_storage`/重试，不会静默丢文件；恢复连接后由调度与对账继续。归档大文件耗时取决于带宽。
- 权限：Win32 53/1326 等错误需先解决 NAS 共享权限/凭据；应用不做凭据管理。

### 迁移与回退步骤（本机已执行一次）

1. `VACUUM INTO` 备份运行中业务库（不可直接拷贝 `app.db`+WAL）。
2. 对 `media_files` 每行按相对路径核对 NAS：已存在且 size+sha256 一致 → 不复制；不一致 → 停止并报告冲突（禁止覆盖）；缺失 → 复制并逐文件 SHA-256 校验，本地源保留。
3. NAS 根写新 `.drama-storage-id`，DB 事务内只改 `settings.mediaDir` / `mediaIdentityLabel`；`downloadsDir` 不变。
4. 重启应用后在设置页/诊断接口确认 `probeStorage('media', UNC)`：writable/readable/identityMatches 均为 true、freeBytes 为数字；再做一次真实下载归档验证。
5. 回退：把 `mediaDir`/`mediaIdentityLabel` 改回原本地路径与旧 label 并重启；本地文件未删除，可直接回退。

### 未验证项

- 重启后真实下载→归档写入 UNC 的端到端结果（需 verifier 在重启后执行）。
- 长时间 SMB 抖动/断连、NAS 重启、并发归档下的行为（本次仅做静态探针与迁移校验）。
- 非 Windows 平台（Docker/NAS 主机侧）的 SMB/NFS 挂载等价性未在本次验证。
