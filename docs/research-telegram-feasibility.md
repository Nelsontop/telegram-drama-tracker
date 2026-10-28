# Telegram 原生客户端接入可行性调研（历史方案，已退出实施）

**选型状态：用户已明确不使用 TDLib。本文保留早期一手调研记录，不是当前实施或验收依据。** 本文全部 API 凭据、tdl/原生库、客户端文件数据库、专属 ID/方法及备份要求均不进入任务清单；当前采用 [官方 Web + 无头浏览器](./research-headless-telegram.md)，以 [主方案](./nas-drama-system-plan.md) 和 [垂直任务](./vertical-delivery-plan.md) 为准。下文结论不代表已执行过真实运行测试。

调研日期：2026-10-26。范围：官方 TDLib、Node.js 封装 tdl，以及服务端下载与恢复语义。

本次只阅读官方文档、官方源码仓库和封装项目文档，没有安装依赖、启动新 Telegram 客户端、操作现有账号、发送消息、下载业务视频或运行端到端测试。下文所有“验收”均为实施时要执行的步骤，不能视为通过记录。

## 结论与证据等级

- **文档已确认**：TDLib + tdl 有无桌面服务端接入路径；API 凭据、二维码和两步验证均有正式接口；预构建声明覆盖 Linux x86_64 / ARM64。
- **设计可确定**：开启消息与文件数据库、独立缓存目录、按官方分页游标扫描、业务任务状态与 TDLib 文件状态分别维护、先归档确认再清理客户端缓存。
- **仍待运行验证**：具体锁定版本组合、ARM64 原生运行、目标网络与代理、真实授权、断点复用字节数、容器退出后的恢复和归档崩溃窗口。
- **仍依赖用户环境**：可用的 API ID / API Hash、账号授权、可访问且允许保存的频道、目标架构运行环境。文档研究不能替代这些实测。

“独立完成端到端验证”在本调研中的要求是：每个承载下述能力的垂直片，应从该片对应的浏览器操作开始，通过真实 API、业务数据库和真实 TDLib 到达可见结果；错误分支必须验证恢复后的数据库与文件，而不是只验证一个函数返回值。确定性故障可通过测试适配器注入，但必须明确标注，与真实 Telegram 验证分别记录。

切片编号依据 [垂直交付计划](./vertical-delivery-plan.md)。调研与实施门槛映射如下：

| 调研项 | 阻塞的垂直片 |
| --- | --- |
| TG-01 授权与关闭 | VS02 Telegram 授权频道；VS06 授权恢复；VS09 会话备份恢复 |
| TG-02 持久化与身份 | VS03 规则预览；VS04 手动下载；VS05 自动订阅；VS08 旧数据迁移 |
| TG-03 分页与编辑 | VS02 频道读取；VS03 规则预览；VS05 自动订阅 |
| TG-04 下载与恢复 | VS04 手动下载；VS06 中断、取消与恢复 |
| TG-05 缓存所有权 | VS01 存储设置；VS04 下载入库；VS07 NAS 故障恢复 |
| TG-06 代理与错误 | VS02 授权连接；VS05 自动订阅；VS06 限流恢复 |
| TG-07 权限与内容保护 | VS03 预览；VS04 下载；VS06 授权或权限变化 |
| TG-08 版本与架构 | VS01 发行环境；VS04 双架构真实链路；VS09 升级及异机恢复 |

## TG-01：授权、凭据与正常停机

**确认事实与来源**

- 用户客户端需要自己的 API ID / API Hash；二维码授权并不能免除应用凭据。[Telegram 凭据](https://core.telegram.org/api/obtaining_api_id)、[初始化参数](https://core.telegram.org/tdlib/docs/classtd_1_1td__api_1_1set_tdlib_parameters.html)
- 二维码授权可由 `requestQrCodeAuthentication` 请求；等待设备确认状态提供 `tg://` 链接，该链接会更新；仍可能进入两步验证密码状态。[二维码请求](https://core.telegram.org/tdlib/docs/classtd_1_1td__api_1_1request_qr_code_authentication.html)、[动态链接](https://core.telegram.org/tdlib/docs/classtd_1_1td__api_1_1authorization_state_wait_other_device_confirmation.html)、[密码状态](https://core.telegram.org/tdlib/docs/classtd_1_1td__api_1_1authorization_state_wait_password.html)
- `close` 会将数据库刷盘并在完成后发送关闭状态；`logOut` 是注销并销毁客户端本地数据，不能用于普通容器停止。[close](https://core.telegram.org/tdlib/docs/classtd_1_1td__api_1_1close.html)、[logOut](https://core.telegram.org/tdlib/docs/classtd_1_1td__api_1_1log_out.html)

**建议**：首版以扫码为主要授权入口；按 TDLib 实际状态展示验证码、密码或其它后续要求，不承诺所有账号总能“一次扫码成功”。未支持的额外授权状态要明确说明并终止该次流程，不能显示假成功。密码和验证码只在请求内短暂使用，不写业务库和日志。普通重启执行 `close`；注销使用独立用户操作。

**剩余实测**：目标账号能否取得应用凭据、扫码后状态分支、同一会话卷跨重建保持登录、远端撤销授权后的状态变化。

**精确验收与证据**：浏览器填写凭据并发起扫码 → 等待二维码更新 → 账号确认 → 如启用两步验证先输一次错误密码再输入正确密码 → 页面显示已连接并能读取账号标识。记录脱敏状态轨迹、前后端请求关联 ID；正常停止并重建容器后保持登录；在测试账号撤销新会话后，页面回到待授权且任务停止，已有媒体记录保留。不得在证据中保存可使用的二维码、密码或会话密钥。

**阻塞垂直片**：Telegram 连接与授权；随后所有真实频道扫描和下载片。

## TG-02：持久化范围与稳定资源身份

**确认事实与来源**

- `use_file_database` 保留文件信息，消息数据库同时隐含开启聊天和文件数据库；`searchChatMessages` 明确不能在消息数据库未启用时使用。[参数](https://core.telegram.org/tdlib/docs/classtd_1_1td__api_1_1set_tdlib_parameters.html)、[搜索要求](https://core.telegram.org/tdlib/docs/classtd_1_1td__api_1_1search_chat_messages.html)
- `remote.id` 可由当前用户跨重启及设备使用，但同一文件可有多个有效 remote ID。`remote.unique_id` 跨用户且随时间保持文件身份，未知时可空。[remoteFile](https://core.telegram.org/tdlib/docs/classtd_1_1td__api_1_1remote_file.html)
- `getRemoteFile` 即使成功，后续使用仍取决于源消息未删除且用户仍可访问；文件库未启用时还需预加载相应对象。[getRemoteFile](https://core.telegram.org/tdlib/docs/classtd_1_1td__api_1_1get_remote_file.html)
- 官方 `file.id` 文档只承诺文件标识，未在该文档中保证新数据库/新账号仍使用同一数值。不能把“跨进程重启必然变化”写成已确认事实，也不能把它当全局持久主键。[file](https://core.telegram.org/tdlib/docs/classtd_1_1td__api_1_1file.html)

**建议**：启用消息数据库；业务库保存账号、频道、消息、附件身份和资源修订版本，并附带 remote ID、可空 unique ID、当前 file ID。unique ID 可用作资源去重辅助，不能替代内容哈希或作为下载凭据。旧脚本的 document ID、消息 ID 与 TDLib ID 分开标记来源，迁移时重新解析，不能直接混用。

**剩余实测**：同卷重启和全新客户端数据库两种场景下如何重新解析既有资源；账号失去来源访问权时的真实错误映射。

**精确验收与证据**：浏览器扫描同一资源两次 → 重启应用再扫描 → 再在隔离的全新测试会话数据库中重新解析。每轮对照来源定位、remote/unique/file ID、资源行数与下载任务数。目标为同业务资源不产生重复任务，不要求数值 file ID 恒定。另用预置的已删除测试消息触发资源不可用，页面显示具体状态，任务不无限重试。

**阻塞垂直片**：来源扫描、订阅去重、重启恢复、旧状态迁移。

## TG-03：频道扫描分页、编辑与消息链接

**确认事实与来源**

- `getChatHistory` 倒序返回，单次请求最多 100 条，但实际可少于请求数；不能以“少于 100 条”认定结束。[getChatHistory](https://core.telegram.org/tdlib/docs/classtd_1_1td__api_1_1get_chat_history.html)
- 当前 `foundChatMessages` 提供 `next_from_message_id`，0 才表示无更多搜索结果；`total_count` 只是近似值或未知。[foundChatMessages](https://core.telegram.org/tdlib/docs/classtd_1_1td__api_1_1found_chat_messages.html)
- `updateMessageEdited` 不包含更新后的消息内容，内容由独立 `updateMessageContent` 通知；只监听编辑时间不足以重做匹配。[编辑事件](https://core.telegram.org/tdlib/docs/classtd_1_1td__api_1_1update_message_edited.html)、[内容事件](https://core.telegram.org/tdlib/docs/classtd_1_1td__api_1_1update_message_content.html)
- 官方提供 `getMessageLink`，可用性受消息属性约束；不能把新 TDLib 消息 ID 原样拼入旧 `t.me/.../id` 逻辑。[getMessageLink](https://core.telegram.org/tdlib/docs/classtd_1_1td__api_1_1get_message_link.html)

**建议**：按锁定版本实际返回结构分页，记录游标和已处理源消息；内容变化生成新修订或重算候选，不能被消息级去重直接丢弃。增量窗口负责新消息，内容事件和范围补扫负责旧消息变化；有限重叠窗口不保证找回任意久远编辑。以 TDLib 返回的链接作为原消息跳转依据。

**剩余实测**：目标频道搜索权限、断线期间消息编辑同步、分页游标推进与旧消息重扫成本。

**精确验收与证据**：预先准备至少 205 条可访问测试消息，含不同剧/季、相似标签、同一附件重发及可核对清单。浏览器运行预览扫描，结果应与清单一致；模拟不足满页的中间页后仍继续；重复扫描无重复候选。测试频道管理员预先修改已扫描消息的集号/附件，在线更新或补扫后页面和数据库应显示新修订，旧资源处于明确状态。此处测试消息的准备由获授权的测试账号执行，不触碰生产频道。

**阻塞垂直片**：规则预览、订阅扫描、候选审核、自动追更。

## TG-04：下载完成、取消与断点复用

**确认事实与来源**

- `downloadFile` 提供优先级、offset/limit，进度与完成通过 `updateFile` 通知；异步调用返回不等于完整下载成功。[downloadFile](https://core.telegram.org/tdlib/docs/classtd_1_1td__api_1_1download_file.html)
- `local.is_downloading_completed` 表示本地完整可用；`downloaded_size` 仅可计算进度，文件实际长度可能更大且存在无效区段。[localFile](https://core.telegram.org/tdlib/docs/classtd_1_1td__api_1_1local_file.html)
- `file.size` 可为 0，`expected_size` 是估计值；不能无条件对估计长度做严格相等判断。[file](https://core.telegram.org/tdlib/docs/classtd_1_1td__api_1_1file.html)
- `cancelDownloadFile` 停止下载，已完成时无操作；要停止已发起的下载，不能把 `only_if_pending` 固定为 true。[cancelDownloadFile](https://core.telegram.org/tdlib/docs/classtd_1_1td__api_1_1cancel_download_file.html)

**建议**：首版明确区分取消和可恢复等待；恢复由 TDLib 文件数据库及文件状态协调，不能拿旧 `.part` 大小自算偏移。以完整标志、已知真实长度和媒体探测共同判定完成。暂停/继续的产品语义要在取消是否保留可复用数据的实测后锁定。

**剩余实测**：网络中断、正常停止、强制退出分别能否重用已下载字节；重复发起 downloadFile、源资源失效及存储不足时的行为。

**精确验收与证据**：使用有合法测试权限且已知源哈希的视频，大小足以观察中断。浏览器提交下载，在约一半进度分别执行断网、正常停止、强制终止三个独立场景；每次恢复后到完整下载。核对前端进度、任务尝试记录、TDLib 文件状态、目标字节数与 SHA-256。通过隔离客户端的网络统计/流量记录证明没有全量重传；若只有最终成功证据，结论只能写“恢复完成”，不能写“断点续传已验证”。取消场景应等客户端确认停止，重启后不自行恢复已取消任务；重新下载必须由明确重试动作触发。

网络统计接口可辅助留证，但必须排除其它任务流量并区分协议开销：[getNetworkStatistics](https://core.telegram.org/tdlib/docs/classtd_1_1td__api_1_1get_network_statistics.html)。

**阻塞垂直片**：下载中心、取消/重试、断网与重启恢复。

## TG-05：客户端缓存与 NAS 媒体文件所有权

**确认事实与来源**

- TDLib 有独立 `files_directory`，`deleteFile` 操作的是 TDLib 文件缓存；`optimizeStorage` 也会删除缓存。[目录参数](https://core.telegram.org/tdlib/docs/classtd_1_1td__api_1_1set_tdlib_parameters.html)、[deleteFile](https://core.telegram.org/tdlib/docs/classtd_1_1td__api_1_1delete_file.html)、[optimizeStorage](https://core.telegram.org/tdlib/docs/classtd_1_1td__api_1_1optimize_storage.html)
- 已有 `archive.mjs` 成功后通过 `unlink(source)` 清理来源。这是原脚本拥有下载文件时的行为，不能未经适配就用于 TDLib 正在管理的缓存文件。

**建议**：TDLib 缓存目录不指向最终媒体根目录。首版从完成的缓存文件复制到归档暂存，校验并发布；业务库确认入库后，再经客户端 API 清理缓存。默认不直接 rename TDLib 缓存到媒体库、不对 TDLib 缓存使用现有归档函数的直接删除逻辑。此为保守设计建议，不是文档保证“rename 必然失败”。首次实现期间显式控制缓存清理，防止业务校验尚未完成即被缓存优化回收。代价是跨阶段会有额外磁盘占用，容量预检必须考虑。

**剩余实测**：入库期间缓存是否保持可读、同文件被多个候选引用时的清理条件、清理后重启不触发再次下载。

**精确验收与证据**：从浏览器触发一次真实下载与归档，在“复制中”“发布后未写库”“已写库未清缓存”各故障点分别停止执行器；重启后验证仅一个正式目标文件，哈希一致，任务自动对账至正确状态。最终通过 deleteFile 清理的只应是客户端缓存；NAS 正式文件与媒体库存保留。再次扫描不重新下载。重复引用同一缓存的两个任务，在最后一个依赖完成前不得提前删除缓存。

**阻塞垂直片**：首条下载到 NAS 的完整链路；入库失败恢复；容量管理。

## TG-06：代理、限流与错误展示

**确认事实与来源**

- TDLib 提供独立 addProxy 接口，可在授权前配置；SOCKS5 代理类型支持账号和密码。不能假定 HTTP_PROXY 环境变量自动生效。[addProxy](https://core.telegram.org/tdlib/docs/classtd_1_1td__api_1_1add_proxy.html)、[SOCKS5](https://core.telegram.org/tdlib/docs/classtd_1_1td__api_1_1proxy_type_socks5.html)
- Telegram RPC 文档定义 FLOOD_WAIT 等等待秒数；这是底层 RPC 文档，不直接等同于 tdl 最终上抛的全部错误形态。[Telegram 错误](https://core.telegram.org/api/errors)
- TDLib error 文档明确 code 和 message 可变化，且 code=406 的 message 不得解析或展示。[TDLib error](https://core.telegram.org/tdlib/docs/classtd_1_1td__api_1_1error.html)

**建议**：连接设置提供明确的直连或已支持代理模式，并测试 DNS、认证和容器网络访问。实现错误适配层保留脱敏的可处理错误类型；限流等待落库，重启不能清零倒计时；406 只展示通用失败状态，不记录/分析该 message。生产环境不故意制造限流。

**剩余实测**：锁定版 TDLib/tdl 实际收到哪些错误、哪些错误由库内部重试、目标网络是否允许直连或需代理。

**精确验收与证据**：浏览器保存错误代理 → 连接诊断明确失败 → 修改为可用代理 → 完成授权后读取一个频道；重建容器仍使用该配置且日志无密码。确定性注入限流等待与 406，验证 UI、数据库下次重试时间、重启后的等待行为及日志脱敏；另做真实断网恢复。证据明确标注“注入限流”，不得写为真实 Telegram 限流实测。

**阻塞垂直片**：Telegram 连接设置、后台追更、错误诊断与恢复。

## TG-07：访问权限、内容保护与附件失效

**确认事实与来源**

- `message.can_be_saved` 表示消息内容能否保存到本地；不能只依据出现视频附件就自动排队。[message](https://core.telegram.org/tdlib/docs/classtd_1_1td__api_1_1message.html)
- 消息不存在时 getMessage 返回 404；remote ID 本身不保证当前仍有访问权限。[getMessage](https://core.telegram.org/tdlib/docs/classtd_1_1td__api_1_1get_message.html)、[getRemoteFile](https://core.telegram.org/tdlib/docs/classtd_1_1td__api_1_1get_remote_file.html)

**建议**：预览与开始下载时分别检查可保存性及资源当前可用性；受保护资源记录拒绝原因，不尝试绕过；失去频道权限只阻塞来源任务，不影响已经完整归档的业务文件。私有频道不做“保证永久可访问”承诺。

**剩余实测**：目标频道实际权限与保护标志、预览后到下载前权限变化、附件替换与删除。

**精确验收与证据**：在预置测试来源中准备允许保存、受保护、已删除、无权限四种资源；浏览器预览后尝试创建任务，只有允许项能够开始下载；其余原因明确、无目标媒体文件、无无限重试。浏览器列出的既有媒体库存不因远端消息失效而丢失。生产频道只做用户有权访问的读取验证。

**阻塞垂直片**：资源预览、候选审核、任务创建和永久失败分类。

## TG-08：版本锁定与双架构运行边界

**确认事实与来源**

- tdl 要求 Node.js 16+、TDLib 1.8.0+，预构建声明覆盖 Linux x86_64 / ARM64；README 同时说明其 ARM64 addon 未在 CI 测试。最低声明不是本项目应选择的运行版本。[tdl README](https://github.com/eilvelia/tdl)
- prebuilt-tdlib 当前文档覆盖 Linux glibc（2.22+）和 musl 的 x86_64/ARM64；运行库作为平台相关 optionalDependencies 安装，不能把 Windows node_modules 复制到 Linux 镜像。[prebuilt-tdlib](https://github.com/eilvelia/tdl/blob/develop/packages/prebuilt-tdlib/README.md)
- 该包文档明确 TDLib API 不应依赖普通 SemVer 假设；可以查询/记录实际 TDLib version 与 commit，并提供匹配的类型信息。官方在线文档内容不一定对应将来锁定的版本。[版本约定](https://github.com/eilvelia/tdl/blob/develop/packages/prebuilt-tdlib/README.md#versioning-conventions)

**建议**：锁定受支持 Node LTS 的具体镜像摘要、tdl 精确版本、prebuilt-tdlib 精确包版本和其实际 TDLib commit，并生成匹配的 API 类型。默认先选 glibc 容器降低组合数；每个目标架构内部各自安装依赖。将固定版本 scheme 或对应类型作为开发契约，不按在线文档盲填当前参数。调研不凭仓库默认分支给出未经验证的“最佳版本”。

**剩余实测**：指定运行时组合可安装、原生库可加载、目标架构授权和真实下载；运行资源与性能指标。现有一手文档没有保证“把 amd64 会话目录直接搬至 ARM64 就可无损接续同一部分下载”，本调研不作此承诺。

**精确验收与证据**：在原生 Linux amd64、原生 Linux arm64 分别使用同一发行版本镜像，从浏览器连接 → 授权 → 读取测试频道 → 下载同一测试附件 → NAS 入库 → 重建容器 → 复核库存。保存镜像 digest、架构、Node/tdl/TDLib version 与 commit、系统 libc、文件哈希、浏览器截图及数据库记录。QEMU 构建/启动只能作为预检，不能替代原生目标架构的完整验收。缺任一架构运行证据就将该架构标注“未验收”，不能将整个片标记完成。

VS09 另做异机恢复验收：在 amd64 对测试客户端正常 close 后备份业务库、会话、必要密钥及文件清单；在同版 ARM64 镜像和隔离存储恢复，检查是否保持授权、远端资源能否重解析、媒体库存与正式视频是否一致，再反向验证 ARM64 → amd64。保持相同逻辑目录与版本作为首个受控用例；路径变化和版本升级另做测试。只有成功保持授权才能宣传“跨架构免重新授权”；若需要重新授权，要在恢复界面清楚展示并验证授权后的去重，不能暗中判为无损会话恢复。部分下载的跨架构字节复用单独留证，不与媒体库存恢复合并成一个通过项。

**阻塞垂直片**：首条真实下载入库链路的部署目标验收，以及最终双架构发布。

## 对主方案的具体修订建议

1. 补充开启 `use_message_database`，不只开启文件库。
2. 将“临时 file_id”改为“不得作为跨客户端数据库/账号的全局业务身份”；新增 remote ID、可空 unique ID 和来源修订版本。
3. 搜索结果使用 `next_from_message_id` 结束条件；短页不等于末页；锁定版 API 不同则按其 scheme 适配。
4. 区分编辑事件与内容事件；旧消息编辑不能单靠有限重叠窗口承诺完整发现。
5. 下载恢复分“最终能恢复完成”和“已证实复用已下载字节”两级；文件大小与 expected_size 不能单独证明完整。
6. 在 TDLib 缓存与归档文件之间建立明确所有权边界；P0 优先复制、校验、发布、写库、客户端缓存清理，不直接套用 archiveFile 的 unlink 行为。
7. 正常关停使用 close，注销单独处理；原消息链接使用官方 getMessageLink。
8. 端到端验收分别记录真实 Telegram、故障注入、原生目标架构证据；未执行项保持待验收，不以调研完成代替系统验证。
