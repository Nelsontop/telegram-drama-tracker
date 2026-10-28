# NAS 追剧系统 GitHub 参考调研

调研日期：2026-10-26。仅调研与方案记录，不包含业务代码修改。

范围：第一版以 Telegram 追剧、下载、NAS 文件入库、结构化数据持久化为核心；采用通用 Docker 部署，目标为 x86_64 / ARM64。以下“可借鉴”均为针对本项目的设计建议，不代表参考项目已支持 Telegram 资源采集。

## 1. 参考项目对比

| 项目 | 官方已核实能力 | 建议借鉴 | 部署与技术事实 | 第一版取舍 |
| --- | --- | --- | --- | --- |
| [Sonarr](https://github.com/Sonarr/Sonarr/blob/develop/README.md) | 从 RSS 监测剧集、补缺集、质量升级、失败后尝试另一资源、手动搜索和拒绝原因、重命名、特别篇与多集文件、媒体库更新 | 剧集/季/集领域模型；“缺集”“已下载”“已入库”的区分；候选资源决策原因；补集与去重 | README 明确 Windows、Linux、macOS、Raspberry Pi 等平台支持；提供 API 文档入口 | 第一版优先复制业务概念，不接入其完整下载生态；质量自动替换可后置 |
| [MoviePilot](https://github.com/jxxghp/MoviePilot/blob/v3/README.md) | 订阅、搜索、下载、整理、刮削、媒体库刷新、消息通知；可组合下载器、媒体服务器、元数据源、消息渠道、插件和工作流 | 完整闭环与设置模块划分；入库后刷新媒体库；外部服务连接检测 | 当前默认分支为 v3；官方明确后端 FastAPI、前端 Vue 3、推荐 Docker；V3 使用独立镜像命名 | 借鉴核心闭环；插件市场、AI Agent、多站点、复杂工作流不进入第一版 |
| [Medusa](https://github.com/pymedusa/Medusa/blob/master/README.md) | 定时搜索、缺集管理、特别篇/整季/多集资源、失败重试、外部 ID 映射、字幕、可配置重命名；copy / move / hardlink / symlink 后处理 | 文件入库策略、编号异常纠正、批量集状态；部署目录和权限模型 | 官方推荐 Docker；官方镜像声明 linux/amd64、linux/arm/v7、linux/arm64；文档明确 /config、/downloads、/tv、/anime、PUID/PGID/TZ | 首版保留“复制或移动 + 入库校验”；硬链接需满足同文件系统条件，不应承诺所有 NAS 共享盘均可使用 |
| [Seerr](https://github.com/seerr-team/seerr/blob/develop/README.md) | Jellyfin/Emby/Plex 集成与已有媒体扫描；电影和剧集请求、按季请求、权限、通知、关注和屏蔽；SQLite / PostgreSQL | 海报与详情页的信息层级、搜索/发现、按季操作、媒体可用状态；未来家庭成员请求功能 | 当前仓库为 seerr-team/seerr；README 提供从 Overseerr/Jellyseerr 的迁移入口、官方安装文档；仓库包含 Dockerfile 和 Compose 文件 | 借鉴产品交互，第一版不做家庭成员审批；其 UI 可参考信息组织，不作为 iOS 视觉规范 |
| [Jellyfin](https://github.com/jellyfin/jellyfin/blob/master/README.md) | 媒体管理、服务器向多端应用提供媒体播放；独立后端和 Web 客户端；API 文档 | 标准媒体目录、入库结果与播放入口；后续媒体库刷新、观看状态同步 | 官方 README 明确跨平台 .NET 服务、独立 jellyfin-web 项目和默认 API 文档地址；安装以官方文档为准 | 用作外部播放器/媒体服务器；本项目第一版只负责追剧和入库，不自建转码与多端播放器 |
| [Autobrr](https://github.com/autobrr/autobrr/blob/develop/README.md) | IRC/RSS 等事件或订阅源、过滤规则、下载动作、通知；可连接远端下载器；内置认证/OIDC、SQLite/PostgreSQL、反向代理子路径支持 | 将“资源发现→过滤→创建任务”拆开；规则命中/排除原因、动作历史；下载器适配边界 | Go + React；文档明确 Linux/FreeBSD/Windows/macOS、x86/ARM 和 Docker；提供 Compose 示例 | 第一版只借鉴规则与动作分离；IRC、RSS、BT/PT 客户端适配后置 |

上述六个仓库在本次 GitHub API 查询中均为 archived=false；这仅说明未归档，不据此推断维护质量、发布稳定性或生产可用性。部署架构支持必须以本项目构建和实机验收为准，不能因参考项目支持某架构就认定本项目已支持。

## 2. 对本项目最有价值的设计结论

1. **核心链路采用成熟媒体自动化的闭环**：频道发现 → 剧集识别 → 订阅匹配 → 候选资源 → 下载 → 文件校验 → 命名与目录整理 → 数据库记录 → 通知。Sonarr、MoviePilot、Medusa 的共同点支持这一模块划分；Telegram 连接与消息解析由本项目自行实现。
2. **资源、下载任务、剧集和媒体文件分别建模**：一个剧集可能有多个消息资源，一条下载任务可能对应多集文件，“下载完成”不等于“文件成功入库”。此处是基于特别篇、多集、整季与后处理能力得出的本项目建模建议。
3. **首版应解释为什么没有下载**：提供未匹配、重复、已有文件、质量不符、下载失败、路径不可写等可见原因；参考 Sonarr 的手动搜索与拒绝原因机制，减少用户只看到“没动静”的排障成本。
4. **NAS 目录与权限属于主要功能**：初始化向导应包含目录映射、读写检测、剩余空间、时区与运行用户；参考 Medusa 的多架构镜像、持久化目录及 PUID/PGID/TZ 设计。应用需要把宿主路径和容器内部路径区别展示。
5. **首版采用清晰的文件入库策略**：临时下载目录与媒体目录分开；校验成功后再归档；入库失败可重试且不会重复下载。跨文件系统移动不能假设为原子操作，硬链接应作为条件满足时的可选策略。此项为本项目工程建议，并非上述 README 对具体实现的保证。
6. **媒体播放交给现有媒体服务器**：Jellyfin 已有多端播放体系；本项目做好标准命名、入库清单和可选刷新/跳转入口即可。观看进度同步需要后续确定媒体服务器和身份映射。
7. **前端参考分工明确**：Seerr 借鉴海报、详情和可用状态；Sonarr 借鉴集状态；Autobrr 借鉴规则和任务日志。iOS 风格另做视觉系统，使用大标题、分组列表、浅色层次、有限玻璃效果、移动端底部导航与桌面侧栏。
8. **第一版维持单体模块化，不搬入整个生态**：Telegram 来源 + 本地下载/入库 + 数据库 + Web 管理先形成可靠闭环。BT/PT、RSS、插件市场、家庭审批、AI 推荐和自建播放器均为后续候选。

## 3. 许可证核实记录

以下仅记录本次实际看到的标识或文件，不对代码复用作法律结论；本次建议以业务机制和交互参考为主，没有复制参考项目源码。

| 项目 | 本次核实结果 | 一手依据 |
| --- | --- | --- |
| Sonarr | README 标注 GNU GPL v3；GitHub API 标识 GPL-3.0 | [README](https://github.com/Sonarr/Sonarr/blob/develop/README.md)、[仓库 API](https://api.github.com/repos/Sonarr/Sonarr) |
| MoviePilot | LICENSE 为 GNU GPL v3；README 另外包含用途声明 | [LICENSE](https://github.com/jxxghp/MoviePilot/blob/v3/LICENSE)、[README](https://github.com/jxxghp/MoviePilot/blob/v3/README.md) |
| Medusa | GitHub API 标识 GPL-3.0；未进一步定位完整许可证文件 | [仓库 API](https://api.github.com/repos/pymedusa/Medusa) |
| Seerr | LICENSE 为 MIT | [LICENSE](https://github.com/seerr-team/seerr/blob/develop/LICENSE) |
| Jellyfin | README 徽章及 GitHub API 标识 GPL-2.0 | [README](https://github.com/jellyfin/jellyfin/blob/master/README.md)、[仓库 API](https://api.github.com/repos/jellyfin/jellyfin) |
| Autobrr | README 明确 GNU GPL v2 or later，即 GPLv2+；GitHub API 使用较粗粒度 GPL-2.0 标识 | [README License 段](https://github.com/autobrr/autobrr/blob/develop/README.md#license) |

## 4. 查证方式与局限

- 通过已连接的 GitHub 工具读取仓库元数据、默认分支 README、必要的许可证和目录文件；未依据搜索摘要作功能判断。
- 调研引用默认分支当前内容，后续可能变化；开发选型阶段应固定具体版本或 commit 后再验证依赖、镜像与 API。
- 本次没有启动或实测上述服务，不评价实际资源占用、吞吐、ARM64 原生依赖完整性或 NAS 品牌兼容性。
- 没有调研 Telegram 客户端库，该部分由主方案另行核实；上述项目不构成本项目 Telegram 采集能力的证明。
