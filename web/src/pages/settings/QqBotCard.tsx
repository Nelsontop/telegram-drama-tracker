import { useEffect, useMemo, useRef, useState } from 'react';
import { api, toApiError } from '../../api.ts';
import { formatRelative, qualityOptionLabel } from '../../format.ts';
import { useAsyncData } from '../../hooks.ts';
import type { Tone } from '../../labels.ts';
import type { QqLlmTestResponse } from '../../types.ts';
import { Icon } from '../../components/Icons.tsx';
import {
  Button,
  Card,
  Field,
  InfoTip,
  ListSkeleton,
  Notice,
  Pill,
  Select,
  TextArea,
  TextInput,
  Toggle,
} from '../../components/Ui.tsx';
import { splitAllowlist, useSettingsForm } from './SettingsForm.tsx';
import { QqCommandLog, qqIntentKindLabel, qqIntentSourceMeta } from './QqCommandLog.tsx';

const QQ_QUALITY_OPTIONS = ['2160p', '1080p', '720p', '480p'] as const;

const QQ_STATE_META: Record<string, { label: string; tone: Tone }> = {
  disabled: { label: '未启用', tone: 'gray' },
  connecting: { label: '连接中', tone: 'blue' },
  connected: { label: '已连接', tone: 'green' },
  error: { label: '异常', tone: 'red' },
};

function qqStateMeta(state?: string | null): { label: string; tone: Tone } {
  if (state && QQ_STATE_META[state]) return QQ_STATE_META[state];
  return { label: state ?? '未知', tone: 'gray' };
}

/**
 * Pure view over the provider's QQ scope: the provider owns the values (the
 * page-level save always writes them) and this card only edits them.
 */
export function QqBotCard() {
  const { qq, qqValues, setQq, qqNotice, setQqNotice, qqEpoch } = useSettingsForm();
  const sources = useAsyncData(() => api.listSources(), []);
  const qqGroups = useAsyncData(() => api.getQqGroups(), []);
  const [testGroupOpenId, setTestGroupOpenId] = useState('');
  const [testText, setTestText] = useState('');
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<{ ok: boolean; text: string } | null>(null);
  const [llmTestText, setLlmTestText] = useState('我想追《庆余年》');
  const [llmTesting, setLlmTesting] = useState(false);
  const [llmTestResult, setLlmTestResult] = useState<QqLlmTestResponse | null>(null);
  const [llmTestError, setLlmTestError] = useState<string | null>(null);
  const [logOpen, setLogOpen] = useState(false);
  const seenQqEpoch = useRef(qqEpoch);

  const discoveredGroups = useMemo(
    () => qqGroups.data ?? qq.data?.groups ?? [],
    [qqGroups.data, qq.data],
  );

  useEffect(() => {
    if (testGroupOpenId) return;
    const first = discoveredGroups[0];
    if (first) setTestGroupOpenId(first.groupOpenId);
  }, [discoveredGroups, testGroupOpenId]);

  // The provider writes QQ config on every page save; refresh the group list
  // only for writes that happened while this panel was mounted.
  useEffect(() => {
    if (seenQqEpoch.current === qqEpoch) return;
    seenQqEpoch.current = qqEpoch;
    qqGroups.reload();
  }, [qqEpoch, qqGroups.reload]);

  const allowlistLines = useMemo(
    () => (qqValues ? splitAllowlist(qqValues.allowlistText) : []),
    [qqValues],
  );

  const addGroupToAllowlist = (groupOpenId: string) => {
    if (!qqValues) return;
    const lines = splitAllowlist(qqValues.allowlistText);
    if (lines.includes(groupOpenId)) {
      setQqNotice({ tone: 'info', text: '该群已在白名单中' });
      return;
    }
    setQq({ allowlistText: [...lines, groupOpenId].join('\n') });
    setQqNotice({ tone: 'info', text: '已加入编辑中的白名单，点右上角「保存设置」后生效' });
  };

  const handleTest = async () => {
    if (testing) return;
    const groupOpenId = testGroupOpenId.trim();
    if (!groupOpenId) {
      setTestResult({ ok: false, text: '请先填写或选择 group_openid' });
      return;
    }
    setTesting(true);
    setTestResult(null);
    try {
      const result = await api.sendQqTest({
        groupOpenId,
        ...(testText.trim() ? { text: testText.trim() } : {}),
      });
      setTestResult(
        result.ok
          ? {
              ok: true,
              text: `测试消息已发送${result.messageId ? `，messageId：${result.messageId}` : ''}`,
            }
          : { ok: false, text: `发送失败：${result.error ?? '服务端未返回原因'}` },
      );
    } catch (reason) {
      setTestResult({ ok: false, text: `发送失败：${toApiError(reason).message}` });
    } finally {
      setTesting(false);
    }
  };

  const handleLlmTest = async () => {
    if (llmTesting) return;
    const text = llmTestText.trim();
    if (!text) {
      setLlmTestError('请先输入一句自然语言指令');
      return;
    }
    setLlmTesting(true);
    setLlmTestResult(null);
    setLlmTestError(null);
    try {
      const result = await api.testQqLlmIntent({ text });
      setLlmTestResult(result);
    } catch (reason) {
      setLlmTestError(toApiError(reason).message);
    } finally {
      setLlmTesting(false);
    }
  };

  if (qq.loading) {
    return (
      <Card>
        <div className="card-head">
          <div>
            <h2 className="card-title">QQ 群机器人</h2>
          </div>
        </div>
        <ListSkeleton rows={3} />
      </Card>
    );
  }

  if (qq.error || !qq.data || !qqValues) {
    return (
      <Card>
        <div className="card-head">
          <div>
            <h2 className="card-title">QQ 群机器人</h2>
          </div>
          <Pill meta={{ label: '不可用', tone: 'gray' }} />
        </div>
        {qq.error ? (
          <Notice tone="warning" title="QQ 机器人接口尚未就绪">
            {qq.error.message}
          </Notice>
        ) : (
          <Notice tone="warning" title="QQ 机器人状态为空">
            服务端未返回可用的 QQ 机器人状态。
          </Notice>
        )}
        <div className="card-foot">
          <Button variant="secondary" icon="refresh" onClick={qq.reload}>
            重新检查
          </Button>
        </div>
      </Card>
    );
  }

  const status = qq.data.status;
  const config = qq.data.config;
  const modules = qq.data.modules;
  const stateMeta = qqStateMeta(status.state);
  const sourceList = sources.data ?? [];
  const selectedSourceKnown =
    !qqValues.defaultSourceId ||
    sourceList.some((source) => String(source.id) === qqValues.defaultSourceId);
  const llmKeyWarning =
    qqValues.llmEnabled && !config.llmApiKeyConfigured && !qqValues.llmApiKey.trim();
  const llmIntent = llmTestResult?.intent;
  const llmSourceMeta = qqIntentSourceMeta(llmIntent?.source);
  const llmTarget = llmIntent?.dramaTitle
    ? llmIntent.dramaTitle
    : typeof llmIntent?.choiceIndex === 'number'
      ? `第 ${llmIntent.choiceIndex} 个`
      : '—';
  return (
    <Card>
      <div className="card-head">
        <div>
          <h2 className="card-title">QQ 群机器人</h2>
        </div>
        <Pill meta={stateMeta} />
      </div>

      {qqNotice ? (
        <Notice tone={qqNotice.tone} onDismiss={() => setQqNotice(null)}>
          {qqNotice.text}
        </Notice>
      ) : null}

      {status.lastError ? (
        <Notice tone="warning" title="最近连接错误">
          {status.lastError}
        </Notice>
      ) : null}

      <div className="qq-status-line">
        <span>provider：{status.provider || '—'}</span>
        <span className="mono">
          AppID：{status.appIdMasked || config.appIdMasked || '未配置'}
        </span>
        <span>{status.lastEventAt ? `最近事件 ${formatRelative(status.lastEventAt)}` : '暂无事件'}</span>
        {status.connectedAt ? <span>连接于 {formatRelative(status.connectedAt)}</span> : null}
        {modules ? (
          <span>
            模块：指令处理 {modules.workflow ? '✓' : '—'} · 进度通知{' '}
            {modules.progress ? '✓' : '—'}
          </span>
        ) : null}
        {!status.enabled ? <span className="qq-status-warn">机器人当前未启用</span> : null}
      </div>

      <div className="form-grid">
        <div className="row row-static">
          <span className="row-main">
            <span className="row-title">启用 QQ 群机器人</span>
          </span>
          <Toggle
            checked={qqValues.enabled}
            onChange={(enabled) => setQq({ enabled })}
            label="启用 QQ 群机器人"
          />
        </div>

        <div className="form-grid two">
          <Field label="AppID">
            <TextInput
              value={qqValues.appId}
              autoComplete="off"
              placeholder={config.appIdMasked ? `已保存 ${config.appIdMasked}，留空不改` : '请输入 AppID'}
              onChange={(event) => setQq({ appId: event.target.value })}
            />
          </Field>
          <Field label="AppSecret">
            <TextInput
              type="password"
              value={qqValues.appSecret}
              autoComplete="new-password"
              placeholder="已保存，留空表示不修改"
              onChange={(event) => setQq({ appSecret: event.target.value })}
            />
          </Field>
        </div>

        <div className="form-grid two">
          <Field label="默认来源频道">
            <Select
              value={qqValues.defaultSourceId}
              onChange={(event) => setQq({ defaultSourceId: event.target.value })}
            >
              <option value="">不指定（自动匹配）</option>
              {!selectedSourceKnown ? (
                <option value={qqValues.defaultSourceId}>{`来源 #${qqValues.defaultSourceId}（不在当前列表）`}</option>
              ) : null}
              {sourceList.map((source) => (
                <option key={source.id} value={source.id}>
                  {source.title}
                  {source.username ? ` · @${source.username.replace(/^@/, '')}` : ''}
                </option>
              ))}
            </Select>
          </Field>
          <Field
            label="默认画质"
            hint={
              <InfoTip label="画质回退说明" tip="4K 无候选时回退到实际可用最高画质。" />
            }
          >
            <Select
              value={qqValues.defaultQuality}
              onChange={(event) => setQq({ defaultQuality: event.target.value })}
            >
              {QQ_QUALITY_OPTIONS.map((quality) => (
                <option key={quality} value={quality}>
                  {qualityOptionLabel(quality)}
                </option>
              ))}
            </Select>
          </Field>
        </div>

        <Field
          label="群白名单"
          hint={
            <InfoTip
              label="群白名单格式"
              tip="每行一个 group_openid，例如 1A2B3C4D；留空表示任意群可用。"
            />
          }
        >
          <TextArea
            value={qqValues.allowlistText}
            rows={4}
            placeholder={'group_openid（每行一个）'}
            onChange={(event) => setQq({ allowlistText: event.target.value })}
          />
        </Field>

        <div className="qq-group-block">
          <p className="field-label">已发现的群（{discoveredGroups.length}）</p>
          {qqGroups.error ? (
            <p className="muted">群列表加载失败：{qqGroups.error.message}</p>
          ) : null}
          {discoveredGroups.length > 0 ? (
            <div className="channel-list">
              {discoveredGroups.map((group) => {
                const inAllowlist = allowlistLines.includes(group.groupOpenId);
                const allowed = Boolean(group.allowed) || inAllowlist;
                return (
                  <div className="channel-row" key={group.groupOpenId}>
                    <div className="channel-main">
                      <span className="channel-title">{group.title || '未命名群'}</span>
                      <span className="channel-sub mono">{group.groupOpenId}</span>
                      <span className="channel-sub">
                        {group.lastSeenAt ? `最近活跃 ${formatRelative(group.lastSeenAt)}` : '暂无活跃记录'}
                      </span>
                    </div>
                    {allowed ? (
                      <Pill meta={{ label: '已加入白名单', tone: 'green' }} dot={false} />
                    ) : (
                      <Button
                        size="sm"
                        variant="secondary"
                        onClick={() => addGroupToAllowlist(group.groupOpenId)}
                      >
                        加入白名单
                      </Button>
                    )}
                  </div>
                );
              })}
            </div>
          ) : (
            <p className="muted">
              把机器人拉进群并 @ 一次后会显示 group_openid。
            </p>
          )}
        </div>

        <div className="row row-static">
          <span className="row-main">
            <span className="row-title">
              入库/失败通知
              <InfoTip
                label="群通知与主动消息配额"
                tip="下载完成或失败时在群内发送通知。主动消息受平台配额限制，无权限或超限时平台返回 40034105。"
              />
            </span>
          </span>
          <Toggle
            checked={qqValues.notifyEnabled}
            onChange={(notifyEnabled) => setQq({ notifyEnabled })}
            label="入库/失败通知"
          />
        </div>

        <div className="form-grid two">
          <Field label="单用户限流（条/分钟）">
            <TextInput
              inputMode="numeric"
              value={qqValues.rateLimitPerUserPerMinute}
              onChange={(event) => setQq({ rateLimitPerUserPerMinute: event.target.value })}
            />
          </Field>
          <Field label="单群限流（条/分钟）">
            <TextInput
              inputMode="numeric"
              value={qqValues.rateLimitPerGroupPerMinute}
              onChange={(event) => setQq({ rateLimitPerGroupPerMinute: event.target.value })}
            />
          </Field>
        </div>

        <div className="qq-section">
          <p className="qq-section-title">
            自然语言指令（LLM）
            <InfoTip
              label="自然语言指令说明"
              tip="群里 @机器人 的文本先由 LLM 判定意图，只放行追剧相关操作；关闭或调用失败时回退到关键词规则。"
            />
          </p>
          {llmKeyWarning ? (
            <Notice tone="warning" title="尚未配置 API Key">
              启用前请先填写并保存 API Key。
            </Notice>
          ) : null}
          <div className="row row-static">
            <span className="row-main">
              <span className="row-title">启用自然语言指令分析</span>
            </span>
            <Toggle
              checked={qqValues.llmEnabled}
              onChange={(llmEnabled) => setQq({ llmEnabled })}
              label="启用自然语言指令分析"
            />
          </div>
          <div className="form-grid two">
            <Field label="接口地址">
              <TextInput
                value={qqValues.llmBaseUrl}
                inputMode="url"
                autoComplete="off"
                placeholder="https://api.deepseek.com/v1"
                onChange={(event) => setQq({ llmBaseUrl: event.target.value })}
              />
            </Field>
            <Field label="模型">
              <TextInput
                value={qqValues.llmModel}
                autoComplete="off"
                placeholder="deepseek-chat"
                onChange={(event) => setQq({ llmModel: event.target.value })}
              />
            </Field>
          </div>
          <div className="form-grid two">
            <Field label="API Key">
              <TextInput
                type="password"
                value={qqValues.llmApiKey}
                autoComplete="new-password"
                disabled={qqValues.clearLlmApiKey}
                placeholder={
                  config.llmApiKeyMasked
                    ? `已保存 ${config.llmApiKeyMasked}，留空不改`
                    : config.llmApiKeyConfigured
                      ? '已保存，留空不改'
                      : 'sk-…'
                }
                onChange={(event) =>
                  setQq({
                    llmApiKey: event.target.value,
                    clearLlmApiKey: event.target.value ? false : qqValues.clearLlmApiKey,
                  })
                }
              />
            </Field>
            <Field
              label="超时（毫秒）"
              hint={
                <InfoTip
                  label="超时说明"
                  tip="范围 1000–15000；超时后回退规则解析。"
                />
              }
            >
              <TextInput
                inputMode="numeric"
                value={qqValues.llmTimeoutMs}
                onChange={(event) => setQq({ llmTimeoutMs: event.target.value })}
              />
            </Field>
          </div>
          <label className="qq-check">
            <input
              type="checkbox"
              checked={qqValues.clearLlmApiKey}
              onChange={(event) =>
                setQq({
                  clearLlmApiKey: event.target.checked,
                  ...(event.target.checked ? { llmApiKey: '' } : {}),
                })
              }
            />
            <span>清除已保存的 API Key（保存后生效）</span>
          </label>

          <div className="qq-section">
            <p className="qq-section-title">
              测试解析
              <InfoTip
                label="测试解析说明"
                tip="只做意图分析，不会建剧、不会下载，也不会写入指令记录。"
              />
            </p>
            <div className="form-grid two">
              <Field label="测试文本">
                <TextInput
                  value={llmTestText}
                  autoComplete="off"
                  placeholder="我想追《庆余年》"
                  onChange={(event) => setLlmTestText(event.target.value)}
                />
              </Field>
            </div>
            <div className="qq-test-actions">
              <Button
                variant="secondary"
                icon="sparkle"
                loading={llmTesting}
                disabled={!llmTestText.trim() || llmTesting}
                onClick={() => void handleLlmTest()}
              >
                测试解析
              </Button>
              {!config.llmApiKeyConfigured ? (
                <span className="muted">尚未配置 API Key，测试会返回 409。</span>
              ) : null}
            </div>
            {llmTestError ? (
              <Notice tone="error" title="测试解析失败">
                {llmTestError}
              </Notice>
            ) : null}
            {llmTestResult ? (
              llmTestResult.ok ? (
                <p className="qq-llm-result">
                  意图 {qqIntentKindLabel(llmIntent?.kind)} · {llmTarget} · 来源{' '}
                  {llmSourceMeta ? llmSourceMeta.label : '—'} · 耗时{' '}
                  {typeof llmIntent?.latencyMs === 'number' ? `${llmIntent.latencyMs} ms` : '—'}
                </p>
              ) : (
                <p className="qq-llm-result qq-llm-result-error">
                  解析失败（来源 {llmSourceMeta ? llmSourceMeta.label : '—'}）：
                  {llmIntent?.error ?? '未知原因'}
                </p>
              )
            ) : null}
          </div>
        </div>

        <div className="qq-section">
          <p className="qq-section-title">发送测试消息</p>
          <div className="form-grid two">
            <Field label="群 group_openid">
              <TextInput
                value={testGroupOpenId}
                list="qq-known-groups"
                autoComplete="off"
                placeholder="group_openid"
                onChange={(event) => setTestGroupOpenId(event.target.value)}
              />
              <datalist id="qq-known-groups">
                {discoveredGroups.map((group) => (
                  <option key={group.groupOpenId} value={group.groupOpenId}>
                    {group.title || group.groupOpenId}
                  </option>
                ))}
              </datalist>
            </Field>
            <Field label="消息内容">
              <TextInput
                value={testText}
                placeholder="追剧机器人测试消息"
                onChange={(event) => setTestText(event.target.value)}
              />
            </Field>
          </div>
          <div className="qq-test-actions">
            <Button
              variant="secondary"
              icon="sources"
              loading={testing}
              disabled={!testGroupOpenId.trim() || testing}
              onClick={() => void handleTest()}
            >
              发送测试消息
            </Button>
            {status.state !== 'connected' ? (
              <span className="muted">连接状态不是「已连接」，测试消息可能失败。</span>
            ) : null}
          </div>
          {testResult ? (
            <Notice tone={testResult.ok ? 'success' : 'error'}>{testResult.text}</Notice>
          ) : null}
        </div>

        <div className="qq-log">
          <button
            type="button"
            className="qq-log-toggle"
            aria-expanded={logOpen}
            onClick={() => setLogOpen((open) => !open)}
          >
            <span className="qq-section-title">最近指令日志</span>
            <Icon name={logOpen ? 'chevronUp' : 'chevronDown'} size={16} />
          </button>
          {logOpen ? <QqCommandLog /> : null}
        </div>
      </div>

      <div className="card-foot">
        <span className="muted">
          AppSecret 仅在提交时传输一次。
        </span>
        <div className="card-head-actions">
          <Button
            variant="secondary"
            icon="refresh"
            onClick={() => {
              qq.reload();
              qqGroups.reload();
            }}
          >
            刷新状态
          </Button>
        </div>
      </div>
    </Card>
  );
}
