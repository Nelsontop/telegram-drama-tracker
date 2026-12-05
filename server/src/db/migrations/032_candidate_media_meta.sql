-- 候选的实测媒体元数据（分辨率 / 时长 / 编码）。
--
-- 来源是 Web K 消息对象里的 `message.media.document.attributes`：
-- `documentAttributeVideo` 自带 `w/h/duration/video_codec`，`documentAttributeImageSize`
-- 自带 `w/h`。适配器过去只认 `documentAttributeFilename`，于是实测分辨率被丢掉，
-- 选源时只能用文本里手写的 `1080p` 标签判断档位。
--
-- 四列全部可空：老候选、机器人来源（没有 document 属性）、以及本轮之前的扫描
-- 都不会有这些值；`width`/`height` 缺失时比较器退回 `quality` 标签，语义与旧行为一致。
-- 不新建索引：这些列只参与内存排序，不进 WHERE。
ALTER TABLE candidates ADD COLUMN width INTEGER;
ALTER TABLE candidates ADD COLUMN height INTEGER;
ALTER TABLE candidates ADD COLUMN duration_seconds REAL;
ALTER TABLE candidates ADD COLUMN video_codec TEXT;
