import { useState } from 'react';
import { api, toApiError } from '../api.ts';
import { describeUnknown, formatBytes, formatDateTime, shortHash, truncate } from '../format.ts';
import { importStateMeta, verifyStateMeta } from '../labels.ts';
import { useAsyncData, useFlash } from '../hooks.ts';
import type { ImportBatchDTO, ImportPreview, ImportRunResult } from '../types.ts';
import {
  AsyncSection,
  Button,
  Card,
  EmptyState,
  Field,
  FlashBar,
  Group,
  InfoTip,
  Notice,
  PageHeader,
  Pill,
  Row,
  RowIcon,
  Sheet,
  TextInput,
} from '../components/Ui.tsx';

function previewCounts(preview: ImportPreview) {
  return {
    sources: preview.sources?.length ?? 0,
    dramas: preview.dramas?.length ?? 0,
    media: preview.media?.length ?? 0,
    conflicts: preview.conflicts?.length ?? 0,
    warnings: preview.warnings?.length ?? 0,
  };
}

function renderUnknownList(items: unknown[] | undefined, emptyLabel: string) {
  if (!items || items.length === 0) return <p className="muted">{emptyLabel}</p>;
  return (
    <ul className="plain-list">
      {items.map((item, index) => (
        <li key={index}>{describeUnknown(item)}</li>
      ))}
    </ul>
  );
}

export function ImportPage() {
  const [dir, setDir] = useState('');
  const [preview, setPreview] = useState<ImportPreview | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [previewing, setPreviewing] = useState(false);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [running, setRunning] = useState(false);
  const [runError, setRunError] = useState<string | null>(null);
  const [runResult, setRunResult] = useState<ImportRunResult | null>(null);
  const { flash, showFlash } = useFlash();
  const batches = useAsyncData(() => api.listImportBatches(), []);

  const handlePreview = async () => {
    if (previewing) return;
    setPreviewing(true);
    setPreviewError(null);
    setRunResult(null);
    try {
      const result = await api.previewLegacyImport(dir.trim() || undefined);
      setPreview(result);
      showFlash('success', 'dry-run 完成：只读取旧数据，没有写入数据库');
    } catch (reason) {
      setPreview(null);
      setPreviewError(toApiError(reason).message);
    } finally {
      setPreviewing(false);
    }
  };

  const handleRun = async () => {
    if (running || !preview) return;
    setRunning(true);
    setRunError(null);
    try {
      const result = await api.runLegacyImport({ dir: dir.trim() || undefined, dryRun: false });
      setRunResult(result);
      setConfirmOpen(false);
      showFlash('success', `导入完成${result.batchId != null ? `（批次 #${result.batchId}）` : ''}`);
      batches.reload();
    } catch (reason) {
      setRunError(toApiError(reason).message);
    } finally {
      setRunning(false);
    }
  };

  const counts = preview ? previewCounts(preview) : null;

  return (
    <>
      <PageHeader title="导入" />

      <FlashBar flash={flash} />

      <Card>
        <div className="card-head">
          <div>
            <h2 className="card-title">
              旧项目数据
              <InfoTip
                label="导入规则说明"
                tip="预演只读、可重复执行；正式导入按目录与文件哈希幂等，冲突与无哈希文件会进入待核对。"
              />
            </h2>
          </div>
        </div>
        <div className="form-grid">
          <Field label="旧项目目录" hint="留空使用默认目录">
            <TextInput
              value={dir}
              autoComplete="off"
              onChange={(event) => setDir(event.target.value)}
              placeholder="留空使用默认目录"
            />
          </Field>
          <div className="auth-actions import-actions">
            <Button variant="secondary" icon="search" loading={previewing} onClick={() => void handlePreview()}>
              预演（dry-run）
            </Button>
            <Button
              variant="primary"
              icon="import"
              disabled={!preview || running}
              onClick={() => setConfirmOpen(true)}
            >
              确认导入
            </Button>
          </div>
        </div>
        {previewError ? (
          <Notice tone="error" title="预演失败">
            {previewError}
          </Notice>
        ) : null}
      </Card>

      {preview && counts ? (
        <Card>
          <div className="card-head">
            <div>
              <h2 className="card-title">预演结果</h2>
            </div>
            <Pill meta={{ label: '仅预览', tone: 'blue' }} />
          </div>

          <div className="stat-grid stat-grid-five">
            <div className="mini-stat">
              <span className="mini-stat-value">{counts.sources}</span>
              <span className="mini-stat-label">来源</span>
            </div>
            <div className="mini-stat">
              <span className="mini-stat-value">{counts.dramas}</span>
              <span className="mini-stat-label">剧集</span>
            </div>
            <div className="mini-stat">
              <span className="mini-stat-value">{counts.media}</span>
              <span className="mini-stat-label">媒体</span>
            </div>
            <div className="mini-stat">
              <span className="mini-stat-value">{counts.conflicts}</span>
              <span className="mini-stat-label">冲突</span>
            </div>
            <div className="mini-stat">
              <span className="mini-stat-value">{counts.warnings}</span>
              <span className="mini-stat-label">警告</span>
            </div>
          </div>

          <div className="preview-section">
            <h3 className="preview-title">媒体文件（{counts.media}）</h3>
            {preview.media && preview.media.length > 0 ? (
              <div className="data-list">
                {preview.media.map((item, index) => {
                  const size = item.sizeBytes ?? item.size;
                  return (
                    <div className="data-row" key={`${item.path ?? index}`}>
                      <div className="data-main">
                        <span className="mono wrap-anywhere">{item.path ?? '（路径缺失）'}</span>
                        <span className="muted">
                          {formatBytes(size)}
                          {item.sha256 ? ` · sha256 ${shortHash(item.sha256)}` : ' · 无可信哈希'}
                        </span>
                      </div>
                      <Pill meta={verifyStateMeta(item.verified ? 'verified' : 'unverified')} dot={false} />
                    </div>
                  );
                })}
              </div>
            ) : (
              <p className="muted">没有扫描到媒体文件。</p>
            )}
          </div>

          <div className="preview-section">
            <h3 className="preview-title">冲突（{counts.conflicts}）</h3>
            {renderUnknownList(preview.conflicts, '没有冲突项。')}
          </div>
          <div className="preview-section">
            <h3 className="preview-title">警告（{counts.warnings}）</h3>
            {renderUnknownList(preview.warnings, '没有警告。')}
          </div>
        </Card>
      ) : null}

      {runResult ? (
        <Card>
          <div className="card-head">
            <div>
              <h2 className="card-title">导入结果</h2>
              <p className="card-sub">
                {runResult.batchId != null ? `批次 #${runResult.batchId}` : '批次编号未返回'}
              </p>
            </div>
            <Pill meta={{ label: '已写入', tone: 'green' }} />
          </div>
          {runResult.summary != null ? (
            <pre className="code-block-pre mono">{JSON.stringify(runResult.summary, null, 2)}</pre>
          ) : (
            <p className="muted">服务端未返回汇总详情。</p>
          )}
          {runResult.mappings && runResult.mappings.length > 0 ? (
            <div className="preview-section">
              <h3 className="preview-title">映射（{runResult.mappings.length}）</h3>
              {renderUnknownList(runResult.mappings, '没有映射记录。')}
            </div>
          ) : null}
        </Card>
      ) : null}

      {runError ? (
        <Notice tone="error" title="导入失败">
          {runError}
        </Notice>
      ) : null}

      <Group header="导入批次">
        <AsyncSection loading={batches.loading} error={batches.error} onRetry={batches.reload}>
          {batches.data && batches.data.length > 0 ? (
            batches.data.map((batch) => <BatchRow key={batch.id} batch={batch} />)
          ) : (
            <EmptyState icon="import" title="还没有导入批次" description="确认导入后批次记录会显示在这里。" />
          )}
        </AsyncSection>
      </Group>

      <Sheet
        open={confirmOpen}
        onClose={() => {
          if (!running) setConfirmOpen(false);
        }}
        title="确认导入"
        footer={
          <>
            <Button variant="plain" onClick={() => setConfirmOpen(false)} disabled={running}>
              取消
            </Button>
            <Button variant="primary" loading={running} onClick={() => void handleRun()}>
              开始导入
            </Button>
          </>
        }
      >
        {runError ? <Notice tone="error">{runError}</Notice> : null}
        <p>
          将把预演结果写入数据库（目录：{dir.trim() || '默认目录'}）。导入是幂等的，可重复执行而不会重复建任务；冲突与缺失文件会进入待核对。
        </p>
        {counts ? (
          <p className="muted">
            预计导入：{counts.dramas} 部剧、{counts.media} 个媒体文件；{counts.conflicts} 个冲突、{counts.warnings} 个警告。
          </p>
        ) : null}
      </Sheet>
    </>
  );
}

function BatchRow({ batch }: { batch: ImportBatchDTO }) {
  const meta = importStateMeta(batch.state);
  const summaryText =
    batch.summary != null
      ? truncate(typeof batch.summary === 'string' ? batch.summary : JSON.stringify(batch.summary), 160)
      : null;
  return (
    <Row
      leading={<RowIcon name="import" tone="purple" />}
      title={`批次 #${batch.id}`}
      subtitle={
        <>
          {batch.sourceDir ?? '目录未知'} · {formatDateTime(batch.createdAt)}
          {batch.dryRun ? ' · dry-run' : ''}
          {summaryText ? <span className="row-sub-extra mono">{summaryText}</span> : null}
        </>
      }
      trailing={<Pill meta={meta} />}
    />
  );
}
