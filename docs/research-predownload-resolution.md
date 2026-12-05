# 下载前识别分辨率 +「同分辨率优先小体积」调研

- 采集时间：2026-12-05
- 结论一句话：**能，且零额外流量**——分辨率与精确字节数都在扫描阶段已经到手的 `document` 对象里；但"同分辨率换更小文件"只能**跨消息/跨源挑候选**，Telegram 不提供服务端转码。
- 证据附件：
  - [artifacts/research/candidate-size-evidence.md](../artifacts/research/candidate-size-evidence.md)：本机库 5.2 万行候选的真实体积分布与"能省多少"量化
  - [artifacts/research/predownload-resolution-probe.md](../artifacts/research/predownload-resolution-probe.md)：页面侧探针设计、代码落点清单、可直接粘贴的只读探针 JS

---

## 1. 一手证据：分辨率就在 `document` 里

### 1.1 部署中 Web K 的 TL schema（本机缓存 bundle 实读）

来源：`data/browser-profile/Default/Service Worker/CacheStorage/ba00623a413aef1be0c65618db85f0b8176e803d/d3e8f95a-186a-4eea-a41d-4095697926d5/e347c45344ce51fa_0`
（`grep -a -o "<predicate>\`,params:..."` 直接读到的构建期 schema，不是二手文档）

```
document: flags, id:long, access_hash:long, file_reference:bytes, date:int,
          mime_type:string, size:long, thumbs:flags.0?Vector<PhotoSize>,
          video_thumbs:flags.1?Vector<VideoSize>, dc_id:int,
          attributes:Vector<DocumentAttribute>

documentAttributeVideo: flags, round_message:flags.0?true,
          supports_streaming:flags.1?true, nosound:flags.3?true,
          duration:double, w:int, h:int, preload_prefix_size:flags.2?int,
          video_start_ts:flags.4?double, video_codec:flags.5?string

documentAttributeImageSize: w:int, h:int
photoSize:           type:string, w:int, h:int, size:int
photoSizeProgressive:type:string, w:int, h:int, sizes:Vector<int>
videoSize:           flags, type:string, w:int, h:int, size:int, video_start_ts
```

结论：文件的**真实像素尺寸（w/h）、时长、编码器（video_codec）、缩略图尺寸**全部随消息元数据一起返回，属于 `messages.getMessages` / `getHistory` / `getMessageByPeer` 的载荷，**不是下载内容的一部分**。

### 1.2 页面内对象已经做过归一化

`appDocsManager.saveDoc()` 在存消息时会遍历 `document.attributes`，把属性提升成 `document` 上的平铺字段（同一 bundle 实读）：

```js
case `documentAttributeFilename`: e.file_name = Ni(n.file_name); break;
case `documentAttributeAudio`:    e.duration = n.duration, e.type = ...; break;
case `documentAttributeVideo`:    e.duration = n.duration, e.w = n.w, e.h = n.h,
                                  e.type = n.pFlags.round_message ? `round` : `video`; break;
case `documentAttributeImageSize`: e.type = `photo`, e.w = n.w, e.h = n.h; break;
case `documentAttributeAnimated`:  e.animated = !0; ...
```

所以要拿分辨率，两条路都行：`doc.w / doc.h`（归一化后的便捷字段），或 `doc.attributes.find(a => a._ === 'documentAttributeVideo')` 的 `w/h`。后者更稳（不依赖 Web K 的归一化细节），**探针应同时读两处**。

### 1.3 我们的适配器现在只取了 3 个字段

`server/src/adapters/playwright/web-state.ts` 的三处 `mapMessage`/扫描循环里，`attributes` 数组**本来就在遍历**（`web-state.ts:1052`、`:2452`、`:2752`），但只匹配 `documentAttributeFilename`，最终只落 `{documentId, fileName, mimeType, sizeBytes}`（`PeerMediaRow`，`web-state.ts:1987`；对外 `AttachmentInfo`，`server/src/adapters/types.ts:75`）。

也就是说：**信息已经拿到手，只是在映射时被丢掉了**。补上分辨率不需要任何额外 RPC、不增加一个字节下载流量。

### 1.4 下载字节数 = `document.size`

下载器已把 `document.size` 当契约：收满不等于声明值就判 `network`（`server/src/adapters/playwright.ts:2146`）。因此 **`size` 就是代理流量的可靠代理量**，误差只有 MTProto 帧与加密填充（每分片数个字节，可忽略）。按体积挑文件 = 按流量挑文件。

---

## 2. 三个必须先分清的问题

| 问题 | 答案 | 依据 |
| --- | --- | --- |
| 未下载能识别分辨率吗？ | **能**，精确 w/h（视频属性 / 图片属性 / 缩略图） | §1.1、§1.2 |
| 未下载能识别体积吗？ | **能**，`document.size` 精确字节 | 现有代码已用 |
| 能要一个"同文件更低码率版本"吗？ | **不能** | 一条 `messageMediaDocument` 只有一个 `document`；客户端没有码率切换请求。`alt_documents` 字段在当前 layer 存在（`flags.5?Vector<Document>`），但 Web K 只是把它索引进 `altDocsByMainMediaDocument`，**没有切换 UI**，剧集频道也不填 |

第 3 行决定了整套方案的边界：**省流量靠"从多个候选里挑"，不靠"把一个大文件变小"**。

### 2.1 我们的库里确实有多个候选

[证据文件](../artifacts/research/candidate-size-evidence.md)实测（`data/app.db`，52,785 行候选，可用 297 行，`size_bytes` 缺失 0 行）：

- tv/movie 剧集单元 124 个，其中 **114 个（91.9%）拥有 ≥2 个可用候选**（8 部剧里 7 部双源）；
- 复刻现有选择器（`quality` 优先 + 800 MB floor + 体积**大**优先）后，仍有 **81 个单元存在"同画质桶内更小的替代品"**；
- 组内 max/min 比值：**p50 = 1.10，p90 = 1.60，max = 1.91**；把这 81 组从"当前会选的最大"换成"桶内最小"，可省 **22.27 GB / 117.01 GB ≈ 19.0%**（摊到全部 114 组是 12.5%）。收益长尾很重：单集最大可省 852 MB。
- 收益集中在少数剧：drama 8 → 29.8%、drama 1 → 14.8%、drama 12 → 10.7%；另外 4 部为 **0%**（最高画质桶每集只有一个候选）。

### 2.2 为什么"文字标签"不能替代实测分辨率

同一标签下的体积矛盾很硬：`2160p` 标签平均 source 1 = 1127 MB、source 3 = 1711 MB；`1080p` 反过来 source 1 = 1983 MB、source 3 = 1239 MB。同标签内仍有多个不同体积的组有 86 组（p50 1.16 / p90 1.63 / max 2.27）。

即：**"1080P"这三个字既不代表像素数，也不代表码率**。现在的 `quality` 100% 来自正文/文件名正则（`matcher.ts:698` `const quality = textQuality ?? fileQuality;`）。要落实"分辨率相同"，必须用实测 w/h 建组，标签只能当兜底。

---

## 3. 分辨率分档：竖屏短剧与遮幅会骗你

"同分辨率"要先归一化成档位，直接用 `height` 判档在两个真实场景会错：

| 场景 | 典型 w×h | 按 height 判 | 正确档位 |
| --- | --- | --- | --- |
| 竖屏短剧（主场景） | 1080×1920 | 1920 → 误判 2160p | 1080p |
| 电影遮幅 2.39:1 | 1920×800 | 800 → 误判 720p | 1080p |
| 4K 遮幅 | 3840×1600 | 1600 → 误判 1080p | 2160p |
| 4:3 老片 | 1440×1080 | 1080 → 1080p ✓ | 1080p |

规则（长边 L、短边 S、比例 r = L/S），已按此实现于 `server/src/services/resolution.ts`：

```
r >= 1.6  →  基准边 B = L × 9/16   // 先折算成 16:9 等效高度再判档
r <  1.6  →  基准边 B = S          // 方形/4:3/16:10 直接用短边

判档阈值（对 B）：B >= 1900 → 2160p；B >= 950 → 1080p；B >= 650 → 720p；否则 480p
```

**为什么长边要折算**：阈值表本身是按 16:9 的**高度**定的（2160/1080/720/480 行）。直接"按长边判档"会把 16:9 的 1280×720（r=1.78、长边 1280）判成 1080p、把竖屏 1080×1920（长边 1920）判成 2160p。折算后：

| 输入 | r | B | 档位 |
| --- | --- | --- | --- |
| 1080×1920（竖屏） | 1.78 | 1920×9/16 = 1080 | 1080p |
| 1920×800（2.39:1 遮幅） | 2.40 | 1920×9/16 = 1080 | 1080p |
| 3840×1600（4K 遮幅） | 2.40 | 3840×9/16 = 2160 | 2160p |
| 1280×720 | 1.78 | 720 | 720p |
| 854×480 | 1.78 | 480 | 480p |
| 1440×1080（4:3） | 1.33 | 1080 | 1080p |
| 2560×1440 | 1.78 | 1440 | 1080p（刻意归入，枚举无 1440） |

再叠加 `round_message` / `nosound` / `documentAttributeAnimated` / 时长过短（< 60s）的过滤，避免把圆视频、无声片段、动图当成剧集画质依据。

---

## 4. 建议的选择策略

现状是**反的**：`compareCandidatesByPreference`（`matcher.ts:75`）在画质之后按体积**从大到小**排（`:84-86`，注释写的是"同标签取更大码率"），`queueing.rankCandidates`（`:498`）与换源 `scheduler.ts:1033 compareAutoSwitchHits`（完全不看体积）沿用同一套。证据里 82/82 组"实际所选 == 同标签最大"，零违例——说明规则确实按最大在跑。

建议改成四段键（前两段是用户诉求，后两段是画质护栏）：

```
1) 分辨率档位（实测优先，缺失回落到声明 quality）  降序
2) 体积                                            升序   ← 用户目标：同分辨率取小
3) 码率守卫：size / duration 低于该档位下限 → 降级
4) 编码器偏好（H.264 vs H.265，可配）→ 发布时间新者优先
```

码率守卫是关键护栏：证据显示存在 1.9 倍体积差，最小值可能已经是糊版。两条判据取其一或叠加：

- **绝对下限**（需 `duration`）：1080p < 1.2 Mbps、720p < 0.8 Mbps 视为可疑，降级到下一档；竖屏短剧可单独放宽。
- **相对下限**（无需时长，只要有 size）：同组同档中位数 × 0.5 以下视为异常小，跳过。好处是零迁移即可上线，坏处是对"整组都糊"无效。

编码器偏好要显式决策：同分辨率同画质下 HEVC 通常比 H.264 小 30–50%，最能省流量；但归档目的地是 Jellyfin（`docs/nas-drama-system-plan.md:90`），浏览器 Web 端不能直放 HEVC、会转码。建议默认 `codec_pref = h264`，允许按订阅/全局切到 `hevc` 或 `smallest`。

---

## 5. 落地改动清单

### 5.1 O1（零迁移，最小闭环）

把实测分辨率折进已有的 `candidates.quality`（`001_init.sql:127`，类型 TEXT，无需 DDL）：当正文与文件名都没写画质时，用实测档位补第三顺位。

- 改动点：`web-state.ts` 三处属性循环 + `ScanAttachmentRow`(`:141`)/`PeerMediaRow`(`:1987`) 加字段；`types.ts:75` `AttachmentInfo` 加可选字段；`playwright.ts:1767` `toScanPage` 透传；`matcher.ts:166/698` 收 w/h 并补第三顺位。
- 代价：丢掉"声明 vs 实测"的区分，无法做码率守卫；且会**改变现有判定**——`qualityPref` 已配置的订阅里，原先"未标注画质 → needs_review"（`matcher.ts:781-787`）的行会变成自动匹配。这是行为变更，必须按 matcher 影响面选测试集。

### 5.2 O2（推荐：加 3 列，语义干净）

迁移 `032_candidate_media_meta.sql`：`candidates` 增加 `width INTEGER`、`height INTEGER`、`duration_seconds REAL`（全部可空，`quality` 语义保持"声明值"不变）。

- 好处：`quality`（声明）与实测分离，可审计"标签撒谎率"；能算码率做守卫；换源、报表、前端都能显示真实尺寸。
- 写入点：`scan-run.ts:483`（注意该 upsert 目前**不刷新** `size_bytes`，新列要不要刷新需明确）、`catalog.ts:1336`、`bot-query.ts:1050`。
- 读取点：`queueing.rankCandidates`(`:498`) 的分组键与排序；`matcher.compareCandidatesByPreference`(`:75`) 调整为分组后取小；`scheduler.compareAutoSwitchHits`(`:1033`) 同步。

### 5.3 兜底 L2（可选，默认关）

频道常直接发 `.mkv/.ts` 纯文件（`attributes` 里没有 `documentAttributeVideo`），此时分辨率未知。可只取前 64 KB 头部再 ffprobe：

- 页面内 `apiManager.invokeApi('upload.getFile', { location: {_: 'inputDocumentFileLocation', id, access_hash, file_reference, thumb_size: ''}, offset, limit })`，`location` 全用页面内活对象（`access_hash` 是大整数，**不要跨 `page.evaluate` 边界传**，仓库已有正确范式 `web-state.ts:820-835`）。
- 命中率分层：mkv 高（Tracks 通常在前几 KB）、ts 中（要撞到带 SPS 的 IDR 帧）、**非 faststart 的 mp4 头部 0 命中**（moov 在尾部，需按 `offset = floor((size-limit)/4096)*4096` 取尾）。
- 成本：每文件 64 KB～1 MB，相对 GB 级可忽略；但计入账号下载配额，建议首版 `L2_ENABLED=false`，只在 L1 缺失且该单元有多个候选时才触发。

### 5.4 后验校正（顺手赚到的）

`media-merge.ts` 的 ffprobe 已经拿到真实 `width/height/videoCodec`（`:139-168`、`:183-224`）。下载完成后回写实测值，可以：

- 统计每个 source 的"标签 vs 实测"偏差，形成信任权重（比 2.2 的粗结论更准）；
- 发现"选了最小结果画质崩了"时自动把该 source 降权。

注意 `probeFile` 是模块私有且 `code !== 0` 直接 throw，不能直接复用（截断文件必然非 0）。

---

## 6. 收益与成本

| 项 | 量 |
| --- | --- |
| 可省流量（同档取小，全库回溯） | 22.27 GB / 117.01 GB ≈ **19%**（摊到所有单元 12.5%） |
| 中位单集收益 | 10%（p90 60%，max 91%） |
| 额外流量成本 | **0 字节**（L1）；L2 每文件 64 KB～1 MB |
| 额外延迟 | L1 0ms（同一次 `getMessageByPeer` 的返回值）；L2 1 次 RPC/文件 |
| 代码面 | O1：5 文件约 12 处；O2：+1 迁移 +3 写入点 +1 前端 DTO |

样本局限：8 部剧 / 2 个频道 / 114 组，综艺（单源、分段）在这套逻辑里没有选择余地，语义未覆盖。

---

## 7. 风险与待决策

1. **码率护栏强度**：同档取小必然有"选到糊版"的风险。要不要开绝对码率下限（需 `duration`）、还是只用相对中位数（零迁移）？
2. **HEVC 开关**：省流量最猛但也最容易在 Jellyfin 触发转码。默认 H.264，还是允许按订阅开 `smallest`？
3. **行为变更**：O1 会让"未标注画质"的行自动匹配；O2 不改变 verdict，只在选择阶段生效——**O2 的爆炸半径更小**。
4. **竖屏与 1440p**：现有 `Quality` 枚举只有 2160/1080/720/480，1440p/竖屏归一化规则要定稿。
5. **未验证**：本轮没有启动浏览器、没有碰账号，所以「真实剧集消息里 `attributes` 确实带 `documentAttributeVideo`」这一点是**schema 级确定、实测待验**；L2 的 `upload.getFile` 可用性、各容器 64 KB 命中率同样未验证。
6. **扫不到的边界**：`scan-run` 的 upsert 不刷新 `size_bytes`，历史行可能是旧体积；新列是否刷新要一并定。

---

## 8. 验收方式（实施后）

1. **探针**：在真实频道跑 `predownload-resolution-probe.md` 里的只读片段，抽 20–30 条附件，确认 `hasVideoAttr / w / h / codec / size` 全部有值，且与下载后 ffprobe 一致（抽 3 条即可）。
2. **单测**：`matcher` 变更 → `55 51 03 18 28`；`scan-run`/`catalog` 写入 → 追加 `04 05 17 27 36`；适配器映射 → `02 10 12`；迁移 → `00 01 47` + `npx tsc -p tsconfig.json --noEmit`。
3. **回溯对账**：用新逻辑对 114 个历史单元重算"会选谁"，与当前记录对比，输出"预期省下的字节数"与"被码率护栏挡下的组"，人工过一遍长尾。
4. **实盘**：开 1 个订阅灰度，跑 2–3 天，比对 `download_tasks.total_bytes` 与历史同剧基线。

---

## 9. 实施状态（2026-12-05 落地）

按 **O2** 实施完毕（`feat-12-05-predownload-resolution`），与本文的差异只有一处措辞：§3 的档位规则，实现取"长边折算 16:9 等效高度"，本文已按实现改写。

| 项 | 落点 |
| --- | --- |
| 档位/码率纯函数 | `server/src/services/resolution.ts`（`resolutionTier` / `bitrateBps` / `bitrateFloorBps` / `isBelowBitrateFloor` / `mediaMetaOf`） |
| 落库 | 迁移 `server/src/db/migrations/032_candidate_media_meta.sql`（`width/height/duration_seconds/video_codec`，均可空） |
| 写入 | `scan-run.ts`（`COALESCE` 只在新值非空时刷新，且"新值非空 + 有差异"才触发 UPDATE）、`catalog.ts`、`bot-query.ts`（显式 NULL） |
| 排序 | `matcher.compareCandidatesByPreference` 第 4 参 `opts.preferSmallerSameResolution`；`queueing.rankCandidates`、`scheduler.compareAutoSwitchHits` 共用 |
| 开关 | `app_settings.preferSmallerSameResolution`，默认 `true`；**前端表单本轮未加**（后端默认即生效，PUT 已支持该字段） |
| 页面侧映射 | `web-state.ts` 四处（scan/search/readPeer/awaitPeer）识别 `documentAttributeVideo`/`ImageSize`，round/animated 一律 null；`adapters/types.ts` 的 `AttachmentInfo` 加可选字段 |
| 对账工具 | `tools/resolution-audit.mjs`（只读；`--json` / `--limit` / `--quality` / `--self-check`；带单元分组自检，跨剧同集合并会直接失败退出） |

**当前真实收益**（`data/app.db`，实测列仍全空 → 按声明标签回退）：124 个单元 / 114 个有替代品 / 旧选 180.55 GiB → 新选 159.10 GiB，**省 21.44 GiB（11.88%）**，与调研 B 口径（12.5%）同量级。迁移 032 落库并跑过一轮扫描后，才会按真实像素分档，届时该数字会重新计算。

**上线注意**：运行中的实例仍是旧代码（迁移未执行）。重启后自动迁移到 032；此后**必须跑一轮扫描**，`candidates.width/height` 才会非空，`resolution-audit` 也会从 `degraded` 转为真像素视图。

**未验证**：真实 `web.telegram.org` 页面上 `documentAttributeVideo` 的端到端取值（只在 fake page 上验证过；schema 级已确认）；L2（64 KB 头部 ffprobe 兜底）按计划**未实施**；`nosound` 与超短片段未过滤。
