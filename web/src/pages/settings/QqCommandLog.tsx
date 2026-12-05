import { useMemo, useState } from 'react';
import {
  isQqCommandFailure,
  isQqCommandState,
  qqCommandStateMeta as taxonomyQqCommandStateMeta,
} from '../../../../shared/taxonomy.ts';
import { api } from '../../api.ts';
import { formatRelative } from '../../format.ts';
import { useAsyncData } from '../../hooks.ts';
import { asTone, type StatusMeta, type Tone } from '../../labels.ts';
import type { QqReplyDTO } from '../../types.ts';
import { Icon } from '../../components/Icons.tsx';
import { Button, EmptyState, ListSkeleton, Notice, Pill } from '../../components/Ui.tsx';

/**
 * Command-state copy comes from `shared/taxonomy.ts` — the same declaration the
 * producer (`services/qq/**`) is gated against, so this log can no longer invent
 * values the backend never writes (`parsing`/`matching`/`binding`/…) or print an
 * unknown one as a bare English token.
 */
function qqCommandStateMeta(state?: string | null): StatusMeta {
  const meta = taxonomyQqCommandStateMeta(state);
  return { label: meta.label, tone: asTone(meta.tone) };
}

/**
 * Tooltip for the state pill: a failure that still answered the user normally
 * (`no_match`, `scan_failed`, `rate_limited`, …) must not read as success, and an
 * unrecognised value keeps its raw token here instead of in the visible copy.
 */
function qqCommandStateHint(state?: string | null): string | undefined {
  if (!state) return undefined;
  if (!isQqCommandState(state)) return `后端状态值：${state}`;
  if (isQqCommandFailure(state)) return '指令未执行，但已回复用户';
  return undefined;
}

function QqCommandStatePill({ state }: { state?: string | null }) {
  const pill = <Pill meta={qqCommandStateMeta(state)} dot={false} />;
  const hint = qqCommandStateHint(state);
  return hint ? <span title={hint}>{pill}</span> : pill;
}

/* Natural-language intent analysis (docs/implementation/qq-llm-intent.md §7). */

const QQ_INTENT_KINDS: Record<string, string> = {
  watch: '追剧',
  status: '查进度',
  choose: '选择候选',
  help: '帮助',
  unsupported: '暂不支持',
  reject: '拒绝',
  unknown: '无法识别',
};

export function qqIntentKindLabel(kind?: string | null): string {
  if (!kind) return '—';
  return QQ_INTENT_KINDS[kind] ?? kind;
}

const QQ_INTENT_SOURCES: Record<string, { label: string; tone: Tone }> = {
  llm: { label: 'LLM', tone: 'purple' },
  rules: { label: '规则', tone: 'blue' },
  fallback: { label: '回退', tone: 'orange' },
};

export function qqIntentSourceMeta(source?: string | null): { label: string; tone: Tone } | null {
  if (!source) return null;
  return QQ_INTENT_SOURCES[source] ?? { label: source, tone: 'gray' };
}

/** Audit reason is truncated in the log and never rendered in full. */
function qqIntentReason(intent?: Record<string, unknown> | null): string | null {
  const reason = intent?.reason;
  if (typeof reason !== 'string') return null;
  const text = reason.trim();
  if (!text) return null;
  return text.length > 120 ? `${text.slice(0, 120)}…` : text;
}

export function QqCommandLog() {
  const messages = useAsyncData(() => api.getQqMessages(50), []);
  const [expanded, setExpanded] = useState<string | null>(null);

  const replyMap = useMemo(() => {
    const map = new Map<string, QqReplyDTO[]>();
    for (const reply of messages.data?.replies ?? []) {
      if (reply.commandId == null) continue;
      const key = String(reply.commandId);
      const list = map.get(key) ?? [];
      list.push(reply);
      map.set(key, list);
    }
    return map;
  }, [messages.data]);

  if (messages.loading) {
    return <ListSkeleton rows={3} />;
  }

  if (messages.error) {
    return (
      <div className="qq-log-error">
        <Notice tone="warning" title="指令日志暂不可用">
          {messages.error.message}
        </Notice>
        <Button size="sm" variant="secondary" icon="refresh" onClick={messages.reload}>
          重试
        </Button>
      </div>
    );
  }

  const commands = (messages.data?.commands ?? []).slice(0, 10);
  if (commands.length === 0) {
    return (
      <EmptyState
        icon="sources"
        title="还没有 QQ 指令"
        description="群里 @机器人 发指令后会显示记录。"
      />
    );
  }

  return (
    <div className="qq-command-list">
      {commands.map((command, index) => {
        const numericKey = command.id ?? command.commandId;
        const key = numericKey !== undefined ? String(numericKey) : `cmd-${index}`;
        const replies =
          command.replies && command.replies.length > 0
            ? command.replies
            : (replyMap.get(key) ?? []);
        const open = expanded === key;
        const intent = command.intent ?? null;
        const intentSource =
          command.intentSource ??
          (intent && typeof intent.source === 'string' ? intent.source : null);
        const intentSourceMeta = qqIntentSourceMeta(intentSource);
        const intentKind =
          intent && typeof intent.kind === 'string' ? qqIntentKindLabel(intent.kind) : null;
        const intentReason = qqIntentReason(intent);
        return (
          <div className="qq-command" key={key}>
            <div className="qq-command-head">
              <span className="qq-command-time">{formatRelative(command.createdAt)}</span>
              <span className="qq-command-badges">
                {intentSourceMeta ? (
                  <Pill
                    meta={{ label: intentSourceMeta.label, tone: intentSourceMeta.tone }}
                    dot={false}
                  />
                ) : null}
                {/* The pill shows the *stored* token: `state` has already been
                    narrowed to a legal value on the wire (unknown → `received`),
                    so only `rawState` can still say 未识别状态. The `?? state`
                    fallback keeps an older API payload (no `rawState` yet) showing
                    its label during a rolling deploy. */}
                <QqCommandStatePill state={command.rawState ?? command.state} />
              </span>
            </div>
            <p className="qq-command-text">{command.rawText || '（无指令文本）'}</p>
            <div className="qq-command-meta">
              <span>群 {command.groupName || command.groupOpenId || '未知'}</span>
              <span>成员 {command.memberName || command.memberOpenId || '未知'}</span>
              {intentKind ? <span>意图 {intentKind}</span> : null}
              {command.result ? (
                <span className="qq-command-result">结果：{command.result}</span>
              ) : null}
            </div>
            {intentReason ? <p className="qq-intent-reason">理由：{intentReason}</p> : null}
            {replies.length > 0 ? (
              <>
                <button
                  type="button"
                  className="qq-replies-toggle"
                  aria-expanded={open}
                  onClick={() => setExpanded(open ? null : key)}
                >
                  <Icon name={open ? 'chevronUp' : 'chevronDown'} size={14} />
                  回复（{replies.length}）
                </button>
                {open ? (
                  <div className="qq-replies">
                    {replies.map((reply, replyIndex) => (
                      <div className="qq-reply" key={reply.id ?? `${key}-${replyIndex}`}>
                        <div className="qq-reply-meta">
                          <span>
                            {reply.kind === 'active'
                              ? '主动消息'
                              : reply.kind === 'passive'
                                ? '被动回复'
                                : (reply.kind ?? '回复')}
                          </span>
                          {typeof reply.msgSeq === 'number' ? <span>seq {reply.msgSeq}</span> : null}
                          <span>{formatRelative(reply.sentAt)}</span>
                        </div>
                        <p className="qq-reply-text">{reply.text || reply.error || '（无内容）'}</p>
                      </div>
                    ))}
                  </div>
                ) : null}
              </>
            ) : null}
          </div>
        );
      })}
    </div>
  );
}
