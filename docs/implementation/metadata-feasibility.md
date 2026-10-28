# 剧集元数据自动抓取可行性验证（集数 + 封面）

- 任务：`task-20`「可行性验证：百度百科自动抓取剧集集数与封面」
- 日期：2026-10-27（Asia/Shanghai）
- 性质：**只做验证与原型**。未修改 `server/`、`web/`、生产测试或配置；未重启 8787 线上服务；未写 `data/`；未跑 git；未新增 npm 依赖。
- 证据等级：本机可行性/受控探针（Windows x64 开发机 + 本机 socks5 代理），**不是** Linux 生产环境验证。
- 探针脚本：[tools/metadata-probe.mjs](../../tools/metadata-probe.mjs)（可重复运行）
- 最终证据：`artifacts/metadata-probe/2026-10-27T050500Z/`（`report.json`、`summary.md`、`console.log`、`screenshots/`、`snippets/`、脚本副本）
- 中间运行（用于观察风控波动，提取器/Bangumi 匹配器修复前，不作结论依据）：`2026-10-27T043400Z`、`2026-10-27T044600Z`、`2026-10-27T045500Z`

## 0. 一句话结论

**可以抓到，但不能把百度百科当作唯一主源。** 用 Playwright + 真实 Chromium 可以突破普通 HTTP 的 403「百度安全验证」，4 个测试词条都在 3 次尝试内至少成功提取过一次「集数 + 封面」；但最终一轮 12 次尝试只有 **6 次完整成功（50%）**、**4 次触发验证码（33%）**，且被限速时单次会卡约 31 秒。**推荐「豆瓣 suggest 主源 + 百度百科第二源（用户偏好时先试但严格限速） + Bangumi 回退」**；封面必须由服务端下载并本地保存（豆瓣图片无 Referer 返回 418）；所有结果必须缓存、串行、遇到验证码立刻熔断该 provider，绝不绕验证码。

## 1. 测试方法与环境

| 项 | 值 |
| --- | --- |
| 宿主 | Windows x64（win32/x64），Node v24.18.0 |
| 浏览器 | Playwright 缓存 Chromium 151.0.7922.34（`chromium-1234`，headless） |
| 网络 | 直连可达百度/豆瓣；Bangumi、中文维基、TMDB 需本机代理 `socks5://127.0.0.1:3067` |
| 测试词条 | 《尚公主》《庆余年》《漫长的季节》《外婆的新世界》（冷门样本） |
| 百度百科 | 真实 Chromium 页面 `https://baike.baidu.com/item/<URL 编码词条>`，每词条 3 次，direct/proxy/direct 交替；UA 为桌面 Chrome，locale zh-CN；不注入 stealth、不点击/破解验证码 |
| Bangumi | `api.bgm.tv` search(type=6 → type=2) + `/v0/subjects/<id>`，UA 带应用标识，请求间隔 ≥1.1s |
| 中文维基 | `zh.wikipedia.org/w/api.php`：`action=parse` 取 wikitext infobox + `pageimages`/`imageinfo` 取封面，代理访问 |
| 豆瓣 | `movie.douban.com/j/subject_suggest?q=<词条>`（JSON），direct 与 proxy 各一次 |
| TMDB | 未提供 `TMDB_API_KEY`，仅验证可达性（无 key 返回 401），列为可选 provider |
| 限速 | 百度每次尝试间隔 3.5s；Bangumi 1.1s/请求；豆瓣 1.2s；维基约 0.3–0.4s；全部串行，无并发 |
| 脱敏 | 证据只保留公开词条信息、状态码、耗时、URL 与截图；不含 Cookie/session/账号信息 |

可重复运行：

```powershell
node tools/metadata-probe.mjs                 # 默认生成 artifacts/metadata-probe/<runId>/
node tools/metadata-probe.mjs --no-proxy      # 不使用代理
node tools/metadata-probe.mjs --terms 尚公主,庆余年 --run-id my-run
```

## 2. 逐源结果

### 2.1 普通 HTTP 基线：稳定 403（与 Lead 初测一致）

`apiRequestContext`（桌面 Chrome UA）直接与经代理请求 `baike.baidu.com/item/尚公主` 均为：

- **HTTP 403**，`content-type: text/html`，耗时约 90–102ms；
- 页面标题 **「百度安全验证」**，正文为空壳（见 `snippets/baike-baseline-http.json`）。

结论：**不能用普通 HTTP/fetch 抓百度百科**；服务端若实现百科源，必须使用真实浏览器（Playwright）且仍受风控。

### 2.2 百度百科（Playwright Chromium，最终运行 `2026-10-27T050500Z`）

每词条 3 次（第 1、3 次直连，第 2 次代理）：

| 词条 | 尝试 | 完整成功(集数+封面) | 成功率 | 验证码(403) | 集数命中 | 封面命中 | 集数值 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 尚公主 | 3 | 1 | 33% | 1 | 1 | 2 | 40 |
| 庆余年 | 3 | 2 | 67% | 0 | 2 | 3 | 46 |
| 漫长的季节 | 3 | 2 | 67% | 1 | 2 | 2 | 12 |
| 外婆的新世界 | 3 | 1 | 33% | 2 | 1 | 1 | 18 |
| **合计** | **12** | **6** | **50%** | **4** | **6** | **8** | — |

- **4/4 词条在 3 次内至少成功过一次「集数 + 封面」**；但单次成功率只有 50%，且每个词条都需要重试。
- 「集数」值与豆瓣/百科词条语义一致（庆余年取的是当前词条季的 46 集，不是两季合计 82）；提取口径必须写入契约（按季/按词条）。
- 风控表现（跨 4 轮、约 20 分钟内重复探测）：
  - 验证码次数：**0/12（045500）→ 4/12（050500）**，另有 2/12（043400、044600）；越连续探测越容易触发；
  - 被限速时单次会**卡 ~31 秒**才返回：要么 403 验证码页，要么 200 但 infoBox 未渲染（有封面、无集数）；
  - 直连与代理都出现过 403，**代理不能规避百度风控**。
- 页面结构（2025-10 当前 React 版）：
  - infoBox 不再是 `.basic-info` + 顶层 `dt`：现为 `<dl class="basicInfoBlock_*"><div class="itemWrapper_*"><dt class="basicInfoItem_*">集&nbsp;&nbsp;数</dt><dd>40 集</dd></div></dl>`，类名带 CSS Modules 哈希；
  - 键名含 `&nbsp;`/全角空格（`集    数`），必须**去空白后再匹配**；
  - 部分页面变体（多义词/未重定向到子词条）DOM 中不渲染 infoBox，但页面 HTML 的嵌入 JSON 里有 `"title":"集数","value":"40 集"`；探针已实现「DOM dt/dd → 嵌入 JSON」双层提取（`episodesSource=dom|embedded-json`）；
  - 封面可从 `img`/`og:image` 提取（`bkimg.cdn.bcebos.com` 等）。
- 证据：`screenshots/baike-*.png`（12 张，含验证码页）、`snippets/baike-*.txt`（状态码、最终 URL、验证码标记、infoBox 摘录）、`snippets/baike-baseline-http.json`。

### 2.3 Bangumi（`api.bgm.tv`，无需 key，经代理，≤1 req/s）

| 词条 | 搜索状态 | 集数 | 封面 | 延迟 | 选中 | 多季歧义 |
| --- | --- | --- | --- | --- | --- | --- |
| 尚公主 | 200 | — | — | 575ms | 无匹配（不自动取无关结果） | 否 |
| 庆余年 | 200 | 46 | 有 | 2298ms | 庆余年 第一季 | **是（5 个候选：第一季/第二季/第三季/特别版/少年风流）** |
| 漫长的季节 | 200 | 12 | 有 | 2060ms | 漫长的季节 | 否 |
| 外婆的新世界 | 200 | 18 | 有 | 2086ms | 外婆的新世界 | 否 |

- 完整度 **3/4**；**必须做标题-季号/年份消歧**，不能取搜索第一条：庆余年首条是「第三季」（eps 未公布 0/null），按标题精确度 + 有集数 + 最早首播日排序才选中第一季 46。
- `api.bgm.tv/v0/subjects/<id>` 的 `eps` 可能为 0（未公布），需要回退 `total_episodes`/搜索结果 `eps`。
- 本机直连 `api.bgm.tv`/`lain.bgm.tv` 超时，**必须走代理**；搜索响应中的图片可能是 `http://`，需归一化为 https。
- 证据：`snippets/bangumi-*.json`（选中 subject 的 id/name/eps/total_episodes/date/image）。

### 2.4 中文维基百科（经代理）

| 词条 | 页面 | 集数 | 封面 | 延迟 |
| --- | --- | --- | --- | --- |
| 尚公主 | 有 | 40 | — | 1310ms |
| 庆余年 | 有 | 82（两季合计，口径不同） | 有 | 1960ms |
| 漫长的季节 | 有 | —（infobox 字段缺失/命名不同） | 有 | 1997ms |
| 外婆的新世界 | 未找到 | — | — | 451ms |

- 完整度 **1/4**；infobox 字段（`| 集数 =`、`| 图片 =`）模板不一致，且「集数」有时是两季合计，**不建议作为主源**，只作补充/交叉校验。
- 证据：`snippets/wikipedia-*.json`。

### 2.5 豆瓣 suggest（JSON，无需 key）

| 词条 | direct 状态/集数/封面/耗时 | proxy 状态/集数/封面/耗时 | 首条 |
| --- | --- | --- | --- |
| 尚公主 | 200 / 40 / 有 / 349ms | 200 / 40 / 有 / 278ms | 尚公主 |
| 庆余年 | 200 / 46 / 有 / 230ms | 200 / 46 / 有 / 275ms | 庆余年 第一季 |
| 漫长的季节 | 200 / 12 / 有 / 100ms | 200 / 12 / 有 / 232ms | 漫长的季节 |
| 外婆的新世界 | 200 / 18 / 有 / 124ms | 200 / 18 / 有 / 270ms | 外婆的新世界 |

- **4/4 完整命中，最快（直连 100–349ms），无需 key，直连与代理都可用**；`episode` 字段直接是集数、`img` 直接是封面 URL。
- 但结果**按季拆分**（庆余年首条为第一季 46），多季剧需要按年份/季号选择或让用户确认。
- 端点是豆瓣搜索建议 JSON，未验证长期稳定性与限流阈值；上一轮曾出现代理返回空数组、下一轮恢复（`2026-10-27T044600Z`），**必须缓存 + 失败重试一次 + 空结果不算强否定**。
- 证据：`snippets/douban-*.json`。

### 2.6 封面外链可用性（无 Referer / 带来源 Referer）

| 来源 | 出口 | 无 Referer | 带 Referer | 结论 |
| --- | --- | --- | --- | --- |
| baike | direct | 200 image/jpeg | 200 | 可直接外链，但仍建议本地缓存 |
| bangumi | proxy | 200 image/jpeg | 200 | 经服务端代理可下载；图片域名直连不通 |
| wikipedia | proxy | 200 image/jpeg | 200 | 经服务端代理可下载 |
| douban | direct | **418**（14 字节） | **200 image/jpeg** | **浏览器外链会失败；服务端下载必须带 `Referer: https://movie.douban.com/`** |

结论：

- **封面统一由服务端下载到本地**（`<dataDir>/posters/` 内容寻址存储，例如 `sha256.<ext>`），不要依赖前端 `<img src=外链>`：
  - 豆瓣无 Referer 返回 418，前端引用会裂图；带来源 Referer 下载可成功；
  - Bangumi/维基图片需要服务端代理才能访问；外链在用户浏览器不可达；
  - 百度虽可直接外链，但为避免防盗链策略变化、混合内容、离线/CSP 问题，也统一本地化。
- 下载约束：仅允许 `image/jpeg|png|webp`，大小 ≤5MB，超时 10s，校验 magic bytes；落盘后可由应用静态/受权路由提供。

## 3. 推荐 provider 顺序

**方案 A（本机证据下的推荐，可靠性优先）**

1. **豆瓣 suggest（主源）**：4/4、~100–350ms、无 key、直连/代理均可；封面服务端带 Referer 下载。
2. **百度百科（第二源，用户偏好时先试）**：真实 Chromium 可抓，但单次成功率 50%、验证码风险随频率上升、限速时 31s 卡顿；仅允许 1–2 次尝试，失败立刻转豆瓣；缓存 ≥30 天；触发 403/验证码后熔断 24h。
3. **Bangumi**：3/4、需代理、多季歧义；作为第三回退，必须按年份/季号消歧。
4. **中文维基**：字段不全，只作交叉校验/补充，不作自动填充依据。
5. **TMDB**：仅当用户提供 API key 时作为可选项（本机无 key 验证，返回 401 已确认可达）。

**方案 B（若产品坚持「百度百科优先」）**

`Baike（最多 2 次、单次超时 10s、重试间隔 ≥5s、遇到 403 立即停止）→ 豆瓣（立即回退）→ Bangumi → 手动`。
理由：4/4 词条在 3 次内都成功过，但 12 次尝试只有 6 次完整、4 次验证码；**必须把百科当“增强项”而不是唯一依赖**，否则创建剧集时约一半概率拿不到集数。

无论方案 A/B，**高置信度自动结果可以覆盖已有值**（2026-10-27 用户决策，选项 2）：`confidence ≥ 0.7 && !ambiguous` 时覆盖总集数/海报，并把旧值记录为 `before → after`；低置信/歧义只提示不写库。用户手动值（provider=manual）同样可被下一次高置信自动刷新覆盖，但必须在审计 note/event 中明确「覆盖了手动值」。界面展示 provider 与 confidence，允许一键覆盖/重试。

## 4. 反爬与运行约束（实现必须遵守）

| provider | 约束 |
| --- | --- |
| 百度百科 | 仅用真实 Chromium（普通 HTTP 必 403）；串行、单浏览器、单页面；**请求间隔 ≥5s，每词条最多 2 次**；单次导航/提取超时 10s（探测中被限速会卡 ~31s，不能让它拖住创建请求）；出现「百度安全验证」/403 立即记录并**熔断该 provider 24h**，不重试、不打码；成功结果缓存 30d；代理不解决风控 |
| 豆瓣 | 串行、间隔 ≥1s；空数组可能为瞬时限流，最多重试 1 次；缓存成功 7d、失败 1d；下载封面必须带 `Referer: https://movie.douban.com/` 与桌面 UA |
| Bangumi | 必须带说明用途的 UA（如 `telegram-drama-tracker/0.1`）；**≤1 req/s**；本机需代理；多季结果必须按年份/季号消歧；缓存 30d |
| 中文维基 | 串行、≤1 req/s、描述性 UA；需代理；只做补充；缓存 30d |
| 通用 | 全局串行（同一时间只允许一个 enrichment 任务）；总超时预算 ≤20s；失败/部分结果都写缓存（负缓存 1d）；任何 provider 失败回退下一个；日志只记录 provider/延迟/confidence/验证码标记，不记录整页 HTML、Cookie 或账号信息；不做验证码识别/打码/绕过 |

## 5. 字段契约建议（给后端/前端实现任务）

```ts
export type MetadataProvider = 'baike' | 'douban' | 'bangumi' | 'wikipedia' | 'tmdb' | 'manual';

export interface PosterAsset {
  sourceUrl: string;      // provider 原始图片 URL（留痕，不直接给前端 img）
  localPath: string;      // 应用自有缓存路径，如 posters/<sha256>.jpg
  mimeType: string;       // image/jpeg | image/png | image/webp
  bytes: number;
}

export interface DramaMetadataSuggestion {
  provider: MetadataProvider;
  providerItemId: string | null; // bangumi subject id / douban subject id / baike lemma id
  matchedTitle: string;          // provider 侧命中的标题
  totalEpisodes: number | null;  // 按季/按词条口径；null=未知
  season: number | null;         // 多季剧建议的季号（无法判定则 null 并标 ambiguous）
  firstAirDate: string | null;   // YYYY-MM-DD
  poster: PosterAsset | null;
  confidence: number;            // 0..1，见下
  ambiguous: boolean;            // 多季/同名歧义，需要用户确认
  note: string | null;           // 人话说明：命中方式/歧义/回退
  sourceUrl: string;             // 词条/条目页，供人工核对
  fetchedAt: string;             // ISO
  ttlSeconds: number;            // 建议缓存 TTL
}
```

- **confidence 规则建议**：标题完全相等 + 年份一致 + 集数存在 → 0.9；标题完全相等无年份 → 0.75；标题带季号前缀且集数存在 → 0.6（`ambiguous=true`，需确认季）；仅包含匹配 → 0.4（只建议不自动填）；无匹配 → 不返回建议。
- **自动应用阈值（2026-10-27 更新）**：`confidence ≥ 0.7 && ambiguous === false && totalEpisodes != null` 时**覆盖** `dramas.total_episodes`（不再要求字段为空），并把旧值记录为 `before → after`；封面在同一建议通过条件且下载校验成功后覆盖 `posterUrl`，旧封面文件按 sha 保留在 `posters/`。`ambiguous` 或 confidence 不足时只在 UI 提示，不自动写库；`aired_episodes`（已播边界）不受元数据影响。
- **覆盖与审计**：自动更新写 `metadata_provider`、`metadata_confidence`、`metadata_fetched_at`、`metadata_note`（含「总集数 36 → 40」「海报已更新」等）；仅在值实际变化时写一条 `category=metadata` 事件（含 provider/confidence/before/after）。`provider=manual` 的值可被高置信刷新覆盖，note/event 必须含「覆盖了手动值」。
- **建议 API**：
  - `POST /api/dramas` 创建后立即返回（不阻塞 >2s 等抓取）；
  - `POST /api/dramas/:id/metadata/refresh`（幂等、可取消、返回 `suggestions`；响应含 `status: applied|suggested|no_match`、`applied` 明细 `{totalEpisodes?: {before,after}, poster?: {replaced,before,after}}`、兼容字段 `suggestion` 与可读 `message`）；
  - `PUT /api/dramas/:id/metadata` 手动覆盖（provider=manual, confidence=1）；
  - 详情页展示「来源：豆瓣 / 百科 · 置信度 0.75 · 重试」。
- **缓存表建议**：`metadata_cache(provider TEXT, query_key TEXT, result_json TEXT, created_at TEXT, expires_at TEXT, PRIMARY KEY(provider, query_key))`；成功 30d、失败 1d；同一 query 并发去重（in-flight map）。
- **封面存储**：`<dataDir>/posters/<sha256>.<ext>`；下载时带各源所需 Referer/UA；校验 content-type + magic bytes + 大小上限；不落原始 HTML；下载失败不阻塞集数写入。

## 6. 实现验证步骤（交给实现子 Agent）

1. 单测 provider 解析：用本目录 `snippets/` 的豆瓣 JSON、Bangumi JSON、维基 JSON、百科 infoBox 文本作为 fixture，覆盖字段映射、季号消歧、confidence、未知字段。
2. 受控 E2E（mock provider，不发外网）：创建剧集 → 异步 enrichment → `totalEpisodes/poster` 写入/高置信覆盖 → 重复刷新幂等 → 手动覆盖可被高置信刷新覆盖并记录 → 低置信/歧义不覆盖 → 失败/超时回退下一个 provider → 熔断后不重试。
3. 真实接入（本机可行性已验，生产实现后复测）：同 4 个词条各 1 次，记录 provider order、结果、耗时、是否触发验证码；确认封面本地文件可读、前端展示不裂图。
4. Linux 容器内复测同样链路（Chromium 依赖、代理配置、poster 下载出网），并记录 arm64 缺口。
5. 观察额度：连续 30 次创建剧集，验证串行、缓存命中、验证码熔断与回退行为，不出现封禁扩大。

## 7. 未验证项与风险

- **未在 Linux 容器/生产网络复测**：本机 Windows + 本机代理结果；生产容器需自带 Chromium、代理可用，验证码策略可能不同。
- **百度百科长期封禁风险**：约 20 分钟 4 轮探测中验证码从 0/12 升到 4/12；持续自动抓取可能进一步升级为 IP/账号级封禁，因此缓存 + 熔断 + 用户手动兜底是硬要求。
- **豆瓣 suggest 非公开契约**：端点无文档、可能变更或限流；需缓存、失败回退与监控。
- **季/集语义差异**：百科/豆瓣/Bangumi 返回的是“某季”或“词条合计”（如庆余年 46 vs 维基 82），实现必须明确按剧的季号匹配，不能直接混用。
- **TMDB**：本机无 key，仅验证端点可达（401）；若要启用需用户提供 key。
- **封面版权/使用**：海报图归版权方，系统仅作个人追剧展示缓存；不对外分发。

## 8. 证据路径

最终运行：`artifacts/metadata-probe/2026-10-27T050500Z/`

| 文件 | 内容 |
| --- | --- |
| `report.json` | 全部尝试的结构化结果（状态码、耗时、验证码、集数、封面、API 片段、hotlink 结果） |
| `summary.md` | 人读汇总表 |
| `console.log` | 运行原始日志 |
| `screenshots/` | 百度百科 12 次尝试截图（含 4 张验证码页） |
| `snippets/` | 百度安全验证基线、每词条 infoBox 摘录、豆瓣/Bangumi/维基原始 JSON、外链封面下载样本 |
| `metadata-probe.mjs` | 本次运行的脚本副本（与 `tools/metadata-probe.mjs` 相同） |

中间运行（风控波动对照）：`2026-10-27T043400Z`、`2026-10-27T044600Z`、`2026-10-27T045500Z`（各自含 `report.json`/`summary.md`/`console.log`；其中前两轮提取器/Bangumi 匹配器尚未修复，仅用于验证码与限速波动观察）。
