import assert from 'node:assert/strict';
import { test } from 'node:test';
import { get, run } from '../src/db/index.ts';
import { nowIso } from '../src/lib/util.ts';
import { createTestApp, waitFor } from '../src/testing/harness.ts';
import { updateSettings } from '../src/services/settings.ts';
import {
  createDisabledQqTransport,
  getQqTransport,
  maskAppId,
  maskSecret,
  resetQqTransportForTests,
  setQqTransportForTests,
  type QqIncomingMessage,
  type QqTransport,
  type QqTransportStatus,
} from '../src/services/qq/transport.ts';
import {
  MAX_QQ_TEXT_BYTES,
  MAX_QQ_TEXT_LENGTH,
  QQ_DEFAULT_WS_URL,
  QQ_GATEWAY_URL,
  QQ_PLATFORM_ERRORS,
  QQ_TOKEN_URL,
  classifyQqHttpFailure,
  createOfficialQqTransport,
  explainQqErrorCode,
  mapGroupAtMessageEvent,
  sanitizeQqError,
  truncateQqText,
  type QqFetch,
  type QqHttpInit,
  type QqHttpResponse,
  type QqSendFailure,
  type QqSocket,
  type QqSocketFactory,
} from '../src/services/qq/official.ts';
import {
  decryptQqSecret,
  deriveQqCredentialKey,
  encryptQqSecret,
  loadQqCredentials,
  saveQqCredentials,
} from '../src/services/qq/credentials.ts';
import {
  qqRuntimeStatus,
  restartQqRuntime,
  startQqRuntime,
  stopQqRuntime,
} from '../src/services/qq/runtime.ts';

/* --------------------------------------------------------------- test doubles */

class FakeSocket implements QqSocket {
  readonly sent: string[] = [];
  closed = false;
  private listeners = new Map<string, ((event: unknown) => void)[]>();

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.dispatch('close', {});
  }

  addEventListener(
    type: 'open' | 'message' | 'close' | 'error',
    listener: (event: unknown) => void,
  ): void {
    const list = this.listeners.get(type) ?? [];
    list.push(listener);
    this.listeners.set(type, list);
  }

  dispatch(type: string, event: unknown): void {
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }

  /** Push one gateway payload (op0/op10/op11) into the transport. */
  pushMessage(payload: Record<string, unknown>): void {
    this.dispatch('message', { data: JSON.stringify(payload) });
  }

  payloads(): Record<string, unknown>[] {
    return this.sent.map((raw) => JSON.parse(raw) as Record<string, unknown>);
  }
}

function jsonResponse(status: number, payload: unknown): QqHttpResponse {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => (typeof payload === 'string' ? payload : JSON.stringify(payload)),
  };
}

interface FakeApiHandlers {
  token?: () => QqHttpResponse;
  gateway?: () => QqHttpResponse;
  send?: (url: string, body: Record<string, unknown>) => QqHttpResponse;
}

interface FakeApi {
  calls: { url: string; init?: QqHttpInit }[];
  sockets: FakeSocket[];
  socketUrls: string[];
  sends: { url: string; body: Record<string, unknown> }[];
  fetchImpl: QqFetch;
  socketFactory: QqSocketFactory;
  tokenRequests(): number;
}

function createFakeApi(handlers: FakeApiHandlers = {}): FakeApi {
  const calls: { url: string; init?: QqHttpInit }[] = [];
  const sockets: FakeSocket[] = [];
  const socketUrls: string[] = [];
  const sends: { url: string; body: Record<string, unknown> }[] = [];
  const tokenRequests = (): number => calls.filter((call) => call.url === QQ_TOKEN_URL).length;
  const fetchImpl: QqFetch = async (url, init) => {
    calls.push({ url, init });
    if (url === QQ_TOKEN_URL) {
      return handlers.token
        ? handlers.token()
        : jsonResponse(200, { access_token: `access-${tokenRequests()}`, expires_in: 7200 });
    }
    if (url === QQ_GATEWAY_URL) {
      return handlers.gateway
        ? handlers.gateway()
        : jsonResponse(200, { url: 'wss://api.bot.qq.com/websocket' });
    }
    const body =
      init?.body && init.body !== ''
        ? (JSON.parse(init.body) as Record<string, unknown>)
        : {};
    sends.push({ url, body });
    return handlers.send ? handlers.send(url, body) : jsonResponse(200, { id: `sent-${sends.length}` });
  };
  const socketFactory: QqSocketFactory = (url) => {
    const socket = new FakeSocket();
    socketUrls.push(url);
    sockets.push(socket);
    return socket;
  };
  return { calls, sockets, socketUrls, sends, fetchImpl, socketFactory, tokenRequests };
}

interface FakeTransport extends QqTransport {
  startedCount(): number;
  stoppedCount(): number;
  activeSends: { groupOpenId: string; text: string }[];
  replies: { groupOpenId: string; messageId: string; text: string }[];
  emit(message: QqIncomingMessage): void;
}

function createFakeTransport(): FakeTransport {
  let started = 0;
  let stopped = 0;
  let connected = false;
  let lastEventAt: string | null = null;
  const handlers = new Set<(message: QqIncomingMessage) => void>();
  const activeSends: { groupOpenId: string; text: string }[] = [];
  const replies: { groupOpenId: string; messageId: string; text: string }[] = [];
  return {
    activeSends,
    replies,
    emit(message: QqIncomingMessage): void {
      lastEventAt = nowIso();
      for (const handler of handlers) handler(message);
    },
    startedCount: () => started,
    stoppedCount: () => stopped,
    async start(): Promise<void> {
      started += 1;
      connected = true;
    },
    async stop(): Promise<void> {
      stopped += 1;
      connected = false;
    },
    status(): QqTransportStatus {
      return {
        enabled: connected,
        provider: 'official',
        state: connected ? 'connected' : 'disabled',
        connectedAt: connected ? nowIso() : null,
        lastEventAt,
        lastError: null,
        appIdMasked: '****0405',
      };
    },
    onMessage(handler) {
      handlers.add(handler);
      return () => {
        handlers.delete(handler);
      };
    },
    async reply(target, text) {
      replies.push({ groupOpenId: target.groupOpenId, messageId: target.messageId, text });
      return { ok: true, messageId: `fake-reply-${replies.length}`, passive: true };
    },
    async sendActive(groupOpenId, text) {
      activeSends.push({ groupOpenId, text });
      return { ok: true, messageId: `fake-active-${activeSends.length}`, passive: false };
    },
  };
}

/** Drive the official transport to a connected state against the fake API. */
async function connectOfficial(
  transport: QqTransport,
  api: FakeApi,
): Promise<FakeSocket> {
  await transport.start();
  const socket = api.sockets[0];
  assert.ok(socket, 'websocket factory must create a socket');
  socket.pushMessage({ op: 10, d: { heartbeat_interval: 45_000 } });
  await waitFor(async () => socket.payloads().some((payload) => payload.op === 2));
  socket.pushMessage({ op: 0, s: 1, t: 'READY', d: { session_id: 'sess-1', shard: [0, 1] } });
  await waitFor(async () => transport.status().state === 'connected');
  return socket;
}

/* ------------------------------------------------------------------ mapping */

test('QQ 事件映射：GROUP_AT_MESSAGE_CREATE → QqIncomingMessage', () => {
  const payload = {
    id: 'msg-1',
    content: '想看 庆余年',
    group_openid: 'group-1',
    author: { member_openid: 'member-1', member_role: 'admin' },
    timestamp: '2026-10-27T01:02:03.000Z',
  };
  const mapped = mapGroupAtMessageEvent(payload);
  assert.ok(mapped);
  assert.equal(mapped.provider, 'official');
  assert.equal(mapped.groupOpenId, 'group-1');
  assert.equal(mapped.memberOpenId, 'member-1');
  assert.equal(mapped.memberRole, 'admin');
  assert.equal(mapped.messageId, 'msg-1');
  assert.equal(mapped.text, '想看 庆余年');
  assert.equal(mapped.receivedAt, '2026-10-27T01:02:03.000Z');
  assert.deepEqual(mapped.raw, payload);

  for (const role of ['member', 'owner'] as const) {
    const result = mapGroupAtMessageEvent({
      ...payload,
      author: { member_openid: 'm', member_role: role },
    });
    assert.equal(result?.memberRole, role);
  }
  assert.equal(
    mapGroupAtMessageEvent({ ...payload, author: { member_openid: 'm' } })?.memberRole,
    'unknown',
  );
  assert.equal(
    mapGroupAtMessageEvent({ ...payload, author: { member_openid: 'm', member_role: 'root' } })
      ?.memberRole,
    'unknown',
  );
  // Unusable payloads are ignored instead of crashing the socket handler.
  assert.equal(mapGroupAtMessageEvent(null), null);
  assert.equal(mapGroupAtMessageEvent({ ...payload, group_openid: '' }), null);
  assert.equal(mapGroupAtMessageEvent({ ...payload, id: '' }), null);
  // QQ strips the @-prefix, we only trim surrounding whitespace.
  assert.equal(mapGroupAtMessageEvent({ ...payload, content: '  状态  ' })?.text, '状态');

  assert.equal(maskAppId('102030405'), '****0405');
  assert.equal(maskAppId(''), null);
  assert.equal(maskAppId(null), null);
  assert.equal(maskSecret('super-secret-value'), '****alue');
  assert.equal(truncateQqText('  短文本  '), '短文本');
  assert.equal(truncateQqText('x'.repeat(MAX_QQ_TEXT_LENGTH + 20)).length, MAX_QQ_TEXT_LENGTH);
  assert.ok(truncateQqText('x'.repeat(50), 10).endsWith('…'));
  // CJK is 3 bytes/char: the byte budget must also hold.
  const longChinese = truncateQqText('剧'.repeat(1500));
  assert.ok(Buffer.byteLength(longChinese, 'utf8') <= MAX_QQ_TEXT_BYTES);
  assert.ok(longChinese.length <= MAX_QQ_TEXT_LENGTH);
  assert.ok(longChinese.endsWith('…'));
});

/* ---------------------------------------------------------- disabled transport */

test('未启用时使用 disabled transport：状态安全、发送返回可读错误', async () => {
  resetQqTransportForTests();
  assert.equal(getQqTransport().status().state, 'disabled');
  assert.equal(getQqTransport().status().enabled, false);

  const disabled = createDisabledQqTransport();
  let received = 0;
  const off = disabled.onMessage(() => {
    received += 1;
  });
  await disabled.start();
  assert.equal(disabled.status().state, 'disabled');
  assert.match(disabled.status().lastError ?? '', /未启用/);
  const reply = await disabled.reply({ groupOpenId: 'g', messageId: 'm' }, 'hello');
  assert.equal(reply.ok, false);
  assert.equal(reply.passive, true);
  assert.match(reply.error ?? '', /未启用/);
  const active = await disabled.sendActive('g', 'hello');
  assert.equal(active.ok, false);
  assert.match(active.error ?? '', /未启用/);
  off();
  await disabled.stop();
  assert.equal(received, 0);
});

/* -------------------------------------------------------------- official transport */

test('官方 transport：token 提前刷新、Identify/Resume、事件映射、心跳与发送体', async () => {
  const clock = { value: Date.UTC(2026, 9, 27, 0, 0, 0) };
  const api = createFakeApi();
  const transport = createOfficialQqTransport({
    appId: '102030405',
    appSecret: 'super-secret-value',
    fetchImpl: api.fetchImpl,
    socketFactory: api.socketFactory,
    now: () => clock.value,
    heartbeatIntervalMs: 20,
    autoReconnect: false,
  });
  const received: QqIncomingMessage[] = [];
  transport.onMessage((message) => received.push(message));
  try {
    const socket = await connectOfficial(transport, api);
    const identify = socket.payloads().find((payload) => payload.op === 2);
    assert.ok(identify, 'hello 后必须发送 op2 Identify');
    const identifyData = identify.d as Record<string, unknown>;
    assert.equal(identifyData.token, 'QQBot access-1');
    assert.equal(identifyData.intents, 1 << 25);
    assert.deepEqual(identifyData.shard, [0, 1]);

    const status = transport.status();
    assert.equal(status.state, 'connected');
    assert.equal(status.enabled, true);
    assert.equal(status.appIdMasked, '****0405');
    assert.ok(status.connectedAt);

    // Heartbeat keeps the connection alive using the op10 interval.
    await waitFor(async () => socket.payloads().some((payload) => payload.op === 1));

    socket.pushMessage({
      op: 0,
      s: 2,
      t: 'GROUP_AT_MESSAGE_CREATE',
      d: {
        id: 'msg-1',
        content: '想看 庆余年',
        group_openid: 'group-1',
        author: { member_openid: 'member-1', member_role: 'owner' },
      },
    });
    await waitFor(async () => received.length === 1);
    assert.equal(received[0]?.groupOpenId, 'group-1');
    assert.equal(received[0]?.memberRole, 'owner');
    assert.equal(received[0]?.text, '想看 庆余年');
    assert.ok(transport.status().lastEventAt);

    // Passive reply: msg_id + increasing msg_seq, plain text (msg_type 0).
    const first = await transport.reply({ groupOpenId: 'group-1', messageId: 'msg-1' }, '收到，正在匹配来源');
    assert.equal(first.ok, true);
    assert.equal(first.passive, true);
    const second = await transport.reply({ groupOpenId: 'group-1', messageId: 'msg-1' }, '已创建订阅');
    assert.equal(second.ok, true);
    assert.deepEqual(api.sends[0]?.body, {
      content: '收到，正在匹配来源',
      msg_type: 0,
      msg_id: 'msg-1',
      msg_seq: 1,
    });
    assert.equal(api.sends[1]?.body.msg_seq, 2);
    assert.equal(api.sends[1]?.body.msg_id, 'msg-1');

    // Active message: no msg_id/msg_seq (20 qpm / 1000 per day budget).
    const active = await transport.sendActive('group-1', '已入库 S01E01');
    assert.equal(active.ok, true);
    assert.equal(active.passive, false);
    assert.deepEqual(api.sends[2]?.body, { content: '已入库 S01E01', msg_type: 0 });
    assert.match(api.sends[2]?.url ?? '', /\/v2\/groups\/group-1\/messages$/);
    // The secret may only appear in the token request body; never in a URL/header.
    for (const call of api.calls) {
      assert.ok(!call.url.includes('super-secret-value'), 'AppSecret 不得出现在请求 URL');
      for (const header of Object.values(call.init?.headers ?? {})) {
        assert.ok(!header.includes('super-secret-value'), 'AppSecret 不得出现在请求头');
      }
    }
    const tokenCall = api.calls.find((call) => call.url === QQ_TOKEN_URL);
    const tokenBody = JSON.parse(tokenCall?.init?.body ?? '{}') as Record<string, unknown>;
    assert.equal(tokenBody.appId, '102030405');
    assert.equal(tokenBody.clientSecret, 'super-secret-value');

    // Empty inputs never reach the network.
    const before = api.sends.length;
    assert.equal((await transport.reply({ groupOpenId: 'g', messageId: '' }, 'x')).ok, false);
    assert.equal((await transport.sendActive('g', '   ')).ok, false);
    assert.equal(api.sends.length, before);

    // Long content is truncated before sending.
    await transport.sendActive('group-1', 'x'.repeat(MAX_QQ_TEXT_LENGTH + 50));
    const truncated = String(api.sends[api.sends.length - 1]?.body.content ?? '');
    assert.equal(truncated.length, MAX_QQ_TEXT_LENGTH);
    assert.ok(truncated.endsWith('…'));

    // Token cache: still valid 60s+ before expiry, refreshed at the boundary.
    assert.equal(api.tokenRequests(), 1);
    clock.value += 7_200_000 - 60_001;
    await transport.reply({ groupOpenId: 'group-1', messageId: 'msg-1' }, '窗口内不刷新');
    assert.equal(api.tokenRequests(), 1);
    clock.value += 1;
    await transport.reply({ groupOpenId: 'group-1', messageId: 'msg-1' }, '过期前刷新');
    assert.equal(api.tokenRequests(), 2);
    const refreshedAuth = api.calls
      .filter((call) => call.url.includes('/v2/groups/'))
      .map((call) => call.init?.headers?.authorization ?? '');
    assert.ok(refreshedAuth.includes('QQBot access-2'));

    // op7 forces a reconnect; the session is resumed with session_id + seq.
    socket.pushMessage({ op: 7 });
    await waitFor(async () => api.sockets.length === 2);
    const resumedSocket = api.sockets[1];
    assert.ok(resumedSocket);
    resumedSocket.pushMessage({ op: 10, d: { heartbeat_interval: 45_000 } });
    await waitFor(async () => resumedSocket.payloads().some((payload) => payload.op === 6));
    const resume = resumedSocket.payloads().find((payload) => payload.op === 6);
    const resumeData = resume?.d as Record<string, unknown>;
    assert.equal(resumeData.session_id, 'sess-1');
    assert.equal(resumeData.seq, 2);
    assert.match(String(resumeData.token), /^QQBot access-/);
  } finally {
    await transport.stop();
  }
  assert.equal(transport.status().state, 'disabled');
  assert.equal(transport.status().enabled, false);
});

test('官方 transport：鉴权/限频/网络错误分类并脱敏', async () => {
  // Token endpoint rejects the credentials (401).
  const badTokenApi = createFakeApi({
    token: () => jsonResponse(401, { code: 100016, message: 'invalid appid or app secret' }),
  });
  const authTransport = createOfficialQqTransport({
    appId: '102030405',
    appSecret: 'super-secret-value',
    fetchImpl: badTokenApi.fetchImpl,
    socketFactory: badTokenApi.socketFactory,
    autoReconnect: false,
  });
  await authTransport.start();
  const authStatus = authTransport.status();
  assert.equal(authStatus.state, 'error');
  assert.match(authStatus.lastError ?? '', /鉴权失败/);
  assert.ok(!(authStatus.lastError ?? '').includes('super-secret-value'));
  await authTransport.stop();

  // Gateway rejects the token (permission) → readable, redacted error.
  const badGatewayApi = createFakeApi({
    gateway: () => jsonResponse(403, { code: 11253, message: '无权限调用该接口' }),
  });
  const permissionTransport = createOfficialQqTransport({
    appId: '102030405',
    appSecret: 'super-secret-value',
    fetchImpl: badGatewayApi.fetchImpl,
    socketFactory: badGatewayApi.socketFactory,
    autoReconnect: false,
  });
  await permissionTransport.start();
  assert.equal(permissionTransport.status().state, 'error');
  assert.match(permissionTransport.status().lastError ?? '', /权限不足/);
  await permissionTransport.stop();

  // Gateway discovery failure falls back to the documented direct WS endpoint.
  const flakyGatewayApi = createFakeApi({
    gateway: () => jsonResponse(500, { message: 'gateway unavailable' }),
  });
  const fallbackTransport = createOfficialQqTransport({
    appId: '102030405',
    appSecret: 'super-secret-value',
    fetchImpl: flakyGatewayApi.fetchImpl,
    socketFactory: flakyGatewayApi.socketFactory,
    autoReconnect: false,
  });
  await fallbackTransport.start();
  assert.equal(fallbackTransport.status().state, 'connecting');
  assert.deepEqual(flakyGatewayApi.socketUrls, [QQ_DEFAULT_WS_URL]);
  await fallbackTransport.stop();

  // Sending hits the platform rate limit: reply fails but stays classified.
  const rateLimitApi = createFakeApi({
    send: () => jsonResponse(429, { code: 40054005, message: '请求过于频繁' }),
  });
  const rateLimitTransport = createOfficialQqTransport({
    appId: '102030405',
    appSecret: 'super-secret-value',
    fetchImpl: rateLimitApi.fetchImpl,
    socketFactory: rateLimitApi.socketFactory,
    autoReconnect: false,
  });
  await rateLimitTransport.start();
  const limited = await rateLimitTransport.reply({ groupOpenId: 'group-1', messageId: 'msg-1' }, '补集');
  assert.equal(limited.ok, false);
  assert.match(limited.error ?? '', /限频/);
  assert.ok(!(limited.error ?? '').includes('access-'));
  assert.equal(rateLimitTransport.status().state, 'connecting');
  await rateLimitTransport.stop();

  // Classification table + sanitizer.
  assert.equal(classifyQqHttpFailure(401, null).kind, 'auth');
  assert.equal(classifyQqHttpFailure(403, null).kind, 'permission');
  assert.equal(classifyQqHttpFailure(429, null).kind, 'rate_limit');
  assert.equal(classifyQqHttpFailure(500, null).kind, 'network');
  assert.equal(
    classifyQqHttpFailure(400, { code: 40054007, message: '消息长度超限' }).kind,
    'content',
  );
  const sanitized = sanitizeQqError(
    'failed: Authorization: QQBot secret-token appSecret=abc123 super-secret-value',
    ['super-secret-value'],
  );
  assert.ok(!sanitized.includes('super-secret-value'));
  assert.ok(!sanitized.includes('secret-token'));
  assert.ok(!sanitized.includes('abc123'));
  assert.ok(sanitized.includes('***'));
  assert.equal(sanitizeQqError('x'.repeat(400)).length, 300);
});

test('官方 transport：平台错误码映射带 code/actionable，发送失败不抛未捕获异常', async () => {
  const expected: [number, string][] = [
    [40034105, 'permission'],
    [40034100, 'rate_limit'],
    [40034101, 'permission'],
    [40034005, 'passive_expired'],
    [40054007, 'content'],
    [40054010, 'content'],
    [40054016, 'bot_offline'],
  ];
  for (const [code, kind] of expected) {
    const spec = explainQqErrorCode(code);
    assert.ok(spec, `code ${code} 必须有映射`);
    assert.equal(spec.kind, kind);
    assert.equal(spec.code, code);
    assert.ok(spec.label.length > 0);
    assert.ok(spec.actionable.length > 0);
    assert.ok(!/appsecret|access_token/i.test(spec.actionable), 'actionable 不得提示密钥');
    const failure = classifyQqHttpFailure(400, { code, message: '平台原始错误' });
    assert.equal(failure.kind, kind);
    assert.equal(failure.code, code);
    assert.ok(failure.message.includes(`code ${code}`));
    assert.equal(failure.actionable, spec.actionable);
    // Only the two documented quota/permission codes carry a back-off horizon:
    // that horizon is what `active-message.ts` reads instead of comparing codes.
    assert.equal(
      failure.retryActiveAfterMs,
      code === 40034105 || code === 40034100 ? 30 * 60 * 1000 : undefined,
    );
  }
  assert.equal(explainQqErrorCode(999999), null);
  assert.equal(explainQqErrorCode(null), null);
  assert.equal(QQ_PLATFORM_ERRORS[40034005]?.retryActiveAfterMs, undefined);
  assert.equal(QQ_PLATFORM_ERRORS[40034105]?.retryActiveAfterMs, 30 * 60 * 1000);
  assert.equal(QQ_PLATFORM_ERRORS[40034100]?.retryActiveAfterMs, 30 * 60 * 1000);

  // A code outside the table: the number is the only identity it has, so it must
  // still travel (callers render `errorCode` from it) while no documented
  // kind/actionable/back-off is invented for it.
  const undocumented = classifyQqHttpFailure(400, {
    code: 40034199,
    message: '平台原始错误',
  });
  assert.equal(undocumented.kind, 'unknown');
  assert.equal(undocumented.code, 40034199);
  assert.equal(undocumented.actionable, undefined);
  assert.equal(undocumented.retryActiveAfterMs, undefined);
  assert.match(undocumented.message, /code 40034199/);
  assert.equal(explainQqErrorCode(40034199), null);

  // Active message without permission: classified result, no thrown exception.
  const api = createFakeApi({
    send: () => jsonResponse(400, { code: 40034105, message: '主动消息失败, 无权限' }),
  });
  const transport = createOfficialQqTransport({
    appId: '102030405',
    appSecret: 'super-secret-value',
    fetchImpl: api.fetchImpl,
    socketFactory: api.socketFactory,
    autoReconnect: false,
  });
  await transport.start();
  try {
    const active = (await transport.sendActive('group-1', '测试主动消息')) as QqSendFailure;
    assert.equal(active.ok, false);
    assert.equal(active.passive, false);
    // The classified value travels with the result; no flat string fields.
    assert.equal(active.failure.code, 40034105);
    assert.equal(active.failure.kind, 'permission');
    assert.match(active.error ?? '', /主动消息无权限/);
    assert.match(active.failure.actionable ?? '', /@机器人/);
    assert.equal(active.failure.retryActiveAfterMs, 30 * 60 * 1000);
    assert.ok(!JSON.stringify(active).includes('super-secret-value'));
    assert.match(transport.status().lastError ?? '', /code 40034105/);

    // Passive failure (msg_id expired) is classified too, still no throw.
    const passive = (await transport.reply(
      { groupOpenId: 'group-1', messageId: 'msg-1' },
      '过期回复',
    )) as QqSendFailure;
    assert.equal(passive.ok, false);
    assert.equal(passive.passive, true);
    assert.equal(passive.failure.code, 40034105);
  } finally {
    await transport.stop();
  }

  // Expired msg_id gets its own actionable classification.
  const expiredApi = createFakeApi({
    send: () => jsonResponse(400, { code: 40034005, message: 'msg_id 已过期' }),
  });
  const expiredTransport = createOfficialQqTransport({
    appId: '102030405',
    appSecret: 'super-secret-value',
    fetchImpl: expiredApi.fetchImpl,
    socketFactory: expiredApi.socketFactory,
    autoReconnect: false,
  });
  await expiredTransport.start();
  try {
    const expired = (await expiredTransport.reply(
      { groupOpenId: 'group-1', messageId: 'msg-1' },
      '窗口外回复',
    )) as QqSendFailure;
    assert.equal(expired.ok, false);
    assert.equal(expired.failure.code, 40034005);
    assert.equal(expired.failure.kind, 'passive_expired');
    assert.match(expired.failure.actionable ?? '', /重新 @机器人/);
  } finally {
    await expiredTransport.stop();
  }

  // Same for a table-outside code on the real send path: the value carries the
  // number through `classifiedSendFailure`, so `String(failure.code)` still
  // renders the `errorCode` the pre-value code produced.
  const unknownApi = createFakeApi({
    send: () => jsonResponse(400, { code: 40034199, message: '未知平台错误' }),
  });
  const unknownTransport = createOfficialQqTransport({
    appId: '102030405',
    appSecret: 'super-secret-value',
    fetchImpl: unknownApi.fetchImpl,
    socketFactory: unknownApi.socketFactory,
    autoReconnect: false,
  });
  await unknownTransport.start();
  try {
    const unknown = (await unknownTransport.sendActive('group-1', '测试主动消息')) as QqSendFailure;
    assert.equal(unknown.ok, false);
    assert.equal(unknown.failure.kind, 'unknown');
    assert.equal(unknown.failure.code, 40034199);
    assert.equal(String(unknown.failure.code), '40034199');
    assert.equal(unknown.failure.actionable, undefined);
    assert.equal(unknown.failure.retryActiveAfterMs, undefined);
  } finally {
    await unknownTransport.stop();
  }
});

/* ---------------------------------------------------------------- credentials */

test('QQ 凭据：AES-256-GCM 只存密文，空白 AppSecret 不覆盖，掩码可读', async () => {
  const t = await createTestApp({ initialized: true });
  try {
    const login = await t.client.login('admin', 'test-password-123');
    assert.equal(login.status, 200);

    const saved = saveQqCredentials({ appId: '102030405', appSecret: 'super-secret-value' });
    assert.equal(saved.configured, true);
    assert.equal(saved.appIdMasked, '****0405');
    assert.equal(saved.appSecretMasked, '****alue');

    const row = get<{ app_id: string; client_secret_cipher: string }>(
      'SELECT app_id, client_secret_cipher FROM qq_credentials WHERE id = 1',
    );
    assert.ok(row);
    assert.equal(row.app_id, '102030405');
    assert.ok(!row.client_secret_cipher.includes('super-secret-value'));
    assert.match(row.client_secret_cipher, /^v1:[A-Za-z0-9_-]+:[A-Za-z0-9_-]+:[A-Za-z0-9_-]+$/);
    assert.equal(decryptQqSecret(row.client_secret_cipher), 'super-secret-value');
    assert.deepEqual(loadQqCredentials(), {
      appId: '102030405',
      appSecret: 'super-secret-value',
    });

    // Blank secret keeps the stored cipher (settings page UX).
    const cipherBefore = row.client_secret_cipher;
    const resaved = saveQqCredentials({ appSecret: '' });
    assert.equal(resaved.configured, true);
    const cipherAfter = get<{ client_secret_cipher: string }>(
      'SELECT client_secret_cipher FROM qq_credentials WHERE id = 1',
    );
    assert.equal(cipherAfter?.client_secret_cipher, cipherBefore);

    // Replacing the AppID keeps the existing secret.
    saveQqCredentials({ appId: '998877665' });
    const changed = get<{ app_id: string; client_secret_cipher: string }>(
      'SELECT app_id, client_secret_cipher FROM qq_credentials WHERE id = 1',
    );
    assert.equal(changed?.app_id, '998877665');
    assert.equal(decryptQqSecret(changed?.client_secret_cipher ?? ''), 'super-secret-value');

    // AES-GCM is randomized and a wrong key fails authentication.
    const key = deriveQqCredentialKey(t.config.sessionSecret);
    const first = encryptQqSecret('same-plaintext', key);
    const second = encryptQqSecret('same-plaintext', key);
    assert.notEqual(first, second);
    assert.equal(decryptQqSecret(first, key), 'same-plaintext');
    assert.throws(() => decryptQqSecret(first, Buffer.alloc(32, 7)), /解密失败/);
    assert.throws(() => decryptQqSecret('not-a-payload'), /格式不合法/);
  } finally {
    await t.close();
  }
});

/* ---------------------------------------------------------------------- routes */

function insertSourceRow(channelKey: string, title: string): number {
  const stamp = nowIso();
  run(
    `INSERT INTO sources (channel_key, title, username, health, last_scan_at, last_error, created_at, updated_at)
     VALUES (?, ?, NULL, 'unknown', NULL, NULL, ?, ?)`,
    channelKey,
    title,
    stamp,
    stamp,
  );
  const row = get<{ id: number }>('SELECT id FROM sources WHERE channel_key = ?', channelKey);
  assert.ok(row);
  return row.id;
}

test('QQ 路由：状态/配置校验/脱敏/测试发送/审计查询', async () => {
  const t = await createTestApp({ initialized: true });
  const fake = createFakeTransport();
  setQqTransportForTests(fake);
  try {
    const login = await t.client.login('admin', 'test-password-123');
    assert.equal(login.status, 200);

    const initial = await t.client.get('/api/qq/status');
    assert.equal(initial.status, 200);
    const initialBody = initial.body as Record<string, unknown>;
    const initialStatus = initialBody.status as Record<string, unknown>;
    const initialConfig = initialBody.config as Record<string, unknown>;
    assert.equal(initialStatus.state, 'disabled');
    assert.equal(initialStatus.enabled, false);
    assert.equal(initialStatus.realNetworkVerified, false);
    assert.match(String(initialStatus.note ?? ''), /待验收/);
    assert.equal(initialConfig.appSecretConfigured, false);
    assert.equal(initialConfig.appIdMasked, null);
    assert.equal(initialBody.groupCount, 0);
    assert.deepEqual(initialBody.groups, []);
    assert.deepEqual(initialBody.modules, { workflow: false, progress: false });

    // Mutations require the explicit same-origin client header.
    const forbidden = await t.client.request('PUT', '/api/qq/config', { qqBotEnabled: true }, {
      'x-dsh-client': '',
    });
    assert.equal(forbidden.status, 403);

    // Without a known group there is nothing to test-send to.
    const noGroup = await t.client.post('/api/qq/test', {});
    assert.equal(noGroup.status, 400);

    // Field validation.
    assert.equal((await t.client.put('/api/qq/config', { qqDefaultQuality: '4800p' })).status, 400);
    assert.equal(
      (await t.client.put('/api/qq/config', { qqRateLimitPerUserPerMinute: 0 })).status,
      400,
    );
    assert.equal(
      (await t.client.put('/api/qq/config', { qqRateLimitPerGroupPerMinute: 101 })).status,
      400,
    );
    assert.equal((await t.client.put('/api/qq/config', { qqDefaultSourceId: 9999 })).status, 400);
    assert.equal((await t.client.put('/api/qq/config', { qqBotProvider: 'onebot' })).status, 400);

    const sourceId = insertSourceRow('qq-test-channel', 'QQ 测试来源');
    const saved = await t.client.put('/api/qq/config', {
      qqBotEnabled: true,
      appId: '102030405',
      appSecret: 'super-secret-value',
      qqBotGroupAllowlist: ['group-1', 'group-2'],
      qqDefaultSourceId: sourceId,
      qqDefaultQuality: '1080p',
      qqRateLimitPerUserPerMinute: 10,
      qqRateLimitPerGroupPerMinute: 30,
    });
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    const savedBody = saved.body as Record<string, unknown>;
    const savedStatus = savedBody.status as Record<string, unknown>;
    const savedConfig = savedBody.config as Record<string, unknown>;
    assert.equal(savedStatus.enabled, true);
    assert.equal(savedStatus.state, 'connected');
    assert.equal(savedStatus.running, true);
    assert.equal(savedConfig.appSecretConfigured, true);
    assert.equal(savedConfig.appIdMasked, '****0405');
    assert.equal(savedConfig.appSecretMasked, '****alue');
    assert.ok(!JSON.stringify(savedBody).includes('super-secret-value'), '响应不得含明文密钥');
    assert.equal(savedConfig.defaultQuality, '1080p');
    assert.equal(savedConfig.defaultSourceId, sourceId);
    assert.deepEqual(savedConfig.allowlist, ['group-1', 'group-2']);
    assert.equal(savedConfig.rateLimitPerUserPerMinute, 10);
    assert.equal(savedConfig.rateLimitPerGroupPerMinute, 30);
    assert.equal(savedConfig.notifyEnabled, true);
    assert.equal(savedConfig.provider, 'official');
    assert.equal(fake.startedCount(), 1);

    // Settings did persist, and the plaintext secret is not in app_settings.
    const botEnabled = get<{ value: string }>(
      "SELECT value FROM app_settings WHERE key = 'qqBotEnabled'",
    );
    assert.equal(botEnabled?.value, '1');
    const leaked = get<{ n: number }>(
      "SELECT COUNT(*) AS n FROM app_settings WHERE value LIKE '%super-secret-value%'",
    );
    assert.equal(Number(leaked?.n ?? 0), 0);
    const cipherBefore = get<{ client_secret_cipher: string }>(
      'SELECT client_secret_cipher FROM qq_credentials WHERE id = 1',
    )?.client_secret_cipher;

    // Blank AppSecret keeps the stored cipher but still reconnects on AppID change.
    const blankSecret = await t.client.put('/api/qq/config', {
      appId: '102030405',
      appSecret: '',
    });
    assert.equal(blankSecret.status, 200);
    const cipherAfter = get<{ client_secret_cipher: string }>(
      'SELECT client_secret_cipher FROM qq_credentials WHERE id = 1',
    )?.client_secret_cipher;
    assert.equal(cipherAfter, cipherBefore);
    assert.equal(fake.startedCount(), 2, '凭据变化后 runtime 应重连');

    // The web settings page uses the short field names; both spellings work.
    const aliased = await t.client.put('/api/qq/config', {
      allowlist: ['group-3'],
      defaultQuality: '720p',
      notifyEnabled: false,
      rateLimitPerUserPerMinute: 7,
      rateLimitPerGroupPerMinute: 15,
    });
    assert.equal(aliased.status, 200, JSON.stringify(aliased.body));
    const aliasConfig = (aliased.body as Record<string, unknown>).config as Record<string, unknown>;
    assert.deepEqual(aliasConfig.allowlist, ['group-3']);
    assert.equal(aliasConfig.defaultQuality, '720p');
    assert.equal(aliasConfig.notifyEnabled, false);
    assert.equal(aliasConfig.rateLimitPerUserPerMinute, 7);
    assert.equal(aliasConfig.rateLimitPerGroupPerMinute, 15);
    assert.equal(fake.startedCount(), 2, '非凭据/开关改动不应重连');

    // 画质别名：4K / 4k / 2160p 统一落库 2160p（与 task-16 的 normalizeQuality 对齐）。
    const quality4k = await t.client.put('/api/qq/config', { defaultQuality: '4K' });
    assert.equal(quality4k.status, 200, JSON.stringify(quality4k.body));
    assert.equal(
      ((quality4k.body as { config: Record<string, unknown> }).config).defaultQuality,
      '2160p',
    );
    const quality4kLower = await t.client.put('/api/qq/config', { qqDefaultQuality: '4k' });
    assert.equal(quality4kLower.status, 200);
    assert.equal(
      ((quality4kLower.body as { config: Record<string, unknown> }).config).defaultQuality,
      '2160p',
    );
    const quality1080 = await t.client.put('/api/qq/config', { defaultQuality: '1080P' });
    assert.equal(quality1080.status, 200);
    assert.equal(
      ((quality1080.body as { config: Record<string, unknown> }).config).defaultQuality,
      '1080p',
    );
    const qualityRejected = await t.client.put('/api/qq/config', { defaultQuality: '8K' });
    assert.equal(qualityRejected.status, 400);
    assert.equal(fake.startedCount(), 2, '画质改动不应重连 runtime');

    const clearedSource = await t.client.put('/api/qq/config', { defaultSourceId: null });
    assert.equal(clearedSource.status, 200);
    assert.equal(
      ((clearedSource.body as { config: Record<string, unknown> }).config).defaultSourceId,
      null,
    );
    const restoredSource = await t.client.put('/api/qq/config', {
      defaultSourceId: sourceId,
      allowlist: ['group-1'],
    });
    assert.equal(restoredSource.status, 200);

    // Groups + command audit are empty until real events land.
    const emptyGroups = await t.client.get('/api/qq/groups');
    assert.deepEqual((emptyGroups.body as { groups: unknown[] }).groups, []);
    const emptyMessages = await t.client.get('/api/qq/messages');
    const emptyBody = emptyMessages.body as Record<string, unknown>;
    assert.deepEqual(emptyBody.commands, []);
    assert.deepEqual(emptyBody.replies, []);
    assert.equal(emptyBody.limit, 20);

    const stamp = nowIso();
    run(
      `INSERT INTO qq_groups (group_openid, title, allowed, default_source_id, first_seen_at, last_seen_at)
       VALUES ('group-1', '测试群', 1, ?, ?, ?)`,
      sourceId,
      stamp,
      stamp,
    );
    run(
      `INSERT INTO qq_commands
         (provider, group_openid, message_id, member_openid, member_role, raw_text, command,
          args_json, state, drama_id, subscription_id, reply_count, created_at, updated_at)
       VALUES ('official', 'group-1', 'msg-1', 'member-1', 'member', '想看 庆余年', 'want',
               ?, 'received', NULL, NULL, 1, ?, ?)`,
      JSON.stringify({ title: '庆余年' }),
      stamp,
      stamp,
    );

    const commandRow = get<{ id: number }>(
      "SELECT id FROM qq_commands WHERE message_id = 'msg-1'",
    );
    assert.ok(commandRow);
    run(
      `INSERT INTO qq_replies (command_id, msg_seq, kind, text, ok, error, sent_at)
       VALUES (?, 1, 'passive', '收到，正在匹配来源', 1, NULL, ?)`,
      commandRow.id,
      stamp,
    );

    const groups = await t.client.get('/api/qq/groups');
    const groupList = (groups.body as { groups: Record<string, unknown>[] }).groups;
    assert.equal(groupList.length, 1);
    assert.equal(groupList[0]?.groupOpenId, 'group-1');
    assert.equal(groupList[0]?.allowed, true);
    assert.equal(groupList[0]?.defaultSourceId, sourceId);

    const messages = await t.client.get('/api/qq/messages?limit=5');
    assert.equal(messages.status, 200);
    const messageBody = messages.body as {
      commands: Record<string, unknown>[];
      replies: Record<string, unknown>[];
    };
    assert.equal(messageBody.commands.length, 1);
    const command = messageBody.commands[0] ?? {};
    assert.equal(command.messageId, 'msg-1');
    assert.equal(command.command, 'want');
    assert.equal(command.groupOpenId, 'group-1');
    assert.equal(command.groupName, '测试群');
    assert.deepEqual(command.args, { title: '庆余年' });
    assert.deepEqual(command.taskIds, []);
    assert.equal(command.replyCount, 1);
    assert.equal(command.result, '收到，正在匹配来源');
    const nestedReplies = command.replies as Record<string, unknown>[];
    assert.equal(nestedReplies.length, 1);
    assert.equal(nestedReplies[0]?.msgSeq, 1);
    assert.equal(nestedReplies[0]?.kind, 'passive');
    assert.equal(nestedReplies[0]?.text, '收到，正在匹配来源');
    assert.equal(messageBody.replies.length, 1);
    assert.equal(messageBody.replies[0]?.commandId, commandRow.id);
    assert.equal(messageBody.replies[0]?.kind, 'passive');
    assert.equal(messageBody.replies[0]?.sentAt, stamp);

    assert.equal((await t.client.get('/api/qq/messages?limit=0')).status, 400);
    assert.equal((await t.client.get('/api/qq/messages?limit=abc')).status, 400);
    assert.equal((await t.client.get('/api/qq/messages?limit=101')).status, 400);
    assert.equal((await t.client.get('/api/qq/messages?limit=100')).status, 200);

    // Test send: defaults to the newest allowlisted group.
    const testSend = await t.client.post('/api/qq/test', {});
    assert.equal(testSend.status, 200, JSON.stringify(testSend.body));
    const testBody = testSend.body as Record<string, unknown>;
    assert.equal(testBody.ok, true);
    assert.equal(testBody.groupOpenId, 'group-1');
    assert.equal(testBody.passive, false);
    assert.equal(fake.activeSends.length, 1);
    assert.match(fake.activeSends[0]?.text ?? '', /测试消息/);

    const explicitSend = await t.client.post('/api/qq/test', {
      groupOpenId: 'group-2',
      text: '仅测试',
    });
    assert.equal(explicitSend.status, 200);
    assert.deepEqual(fake.activeSends[1], { groupOpenId: 'group-2', text: '仅测试' });

    // Disabling the bot tears the transport down.
    const disabled = await t.client.put('/api/qq/config', { enabled: false });
    assert.equal(disabled.status, 200);
    const disabledBody = disabled.body as Record<string, unknown>;
    const disabledStatus = disabledBody.status as Record<string, unknown>;
    const disabledConfig = disabledBody.config as Record<string, unknown>;
    assert.equal(disabledStatus.enabled, false);
    assert.equal(disabledStatus.state, 'disabled');
    assert.ok(fake.stoppedCount() >= 1);
    const afterDisable = await t.client.post('/api/qq/test', {});
    assert.equal(afterDisable.status, 409);

    // Secret is still stored (masked), just not used while disabled.
    assert.equal(disabledConfig.appSecretConfigured, true);
    assert.equal(disabledConfig.appIdMasked, '****0405');
  } finally {
    await stopQqRuntime().catch(() => undefined);
    resetQqTransportForTests();
    await t.close();
  }
});

/* --------------------------------------------------------------------- runtime */

test('QQ runtime：qq_bot_state 镜像随连接状态迁移（connected / 断连 / 重连 / stopped），重复状态不刷库', async () => {
  const t = await createTestApp({ initialized: true });
  const originalFetch = globalThis.fetch;
  const originalWebSocket = globalThis.WebSocket;
  const sockets: FakeSocket[] = [];
  resetQqTransportForTests();

  class MirrorWebSocket extends FakeSocket {
    constructor(_url: string) {
      super();
      sockets.push(this);
    }
  }

  const fetchImpl: QqFetch = async (url) => {
    if (url === QQ_TOKEN_URL) {
      return jsonResponse(200, { access_token: 'access-mirror', expires_in: 7200 });
    }
    if (url === QQ_GATEWAY_URL) {
      return jsonResponse(200, { url: 'wss://api.bot.qq.com/websocket' });
    }
    return jsonResponse(200, { id: 'sent-mirror' });
  };
  globalThis.fetch = ((url: string, init?: QqHttpInit) =>
    fetchImpl(url, init)) as unknown as typeof fetch;
  globalThis.WebSocket = MirrorWebSocket as unknown as typeof WebSocket;

  const mirror = (): { state: string; enabled: number; last_error: string | null; connected_at: string | null; updated_at: string } | undefined =>
    get<{ state: string; enabled: number; last_error: string | null; connected_at: string | null; updated_at: string }>(
      'SELECT state, enabled, last_error, connected_at, updated_at FROM qq_bot_state WHERE id = 1',
    );

  try {
    saveQqCredentials({ appId: '102030405', appSecret: 'super-secret-value' });
    updateSettings({ qqBotEnabled: true });
    const runtime = await startQqRuntime();
    assert.equal(runtime.enabled, true);

    await waitFor(async () => sockets.length >= 1, { timeoutMs: 2000, label: 'gateway socket' });
    const first = sockets[0];
    assert.ok(first);
    first.pushMessage({ op: 10, d: { heartbeat_interval: 60_000 } });
    await waitFor(async () => first.payloads().some((payload) => payload.op === 2), {
      timeoutMs: 2000,
      label: 'identify',
    });
    first.pushMessage({ op: 0, s: 1, t: 'READY', d: { session_id: 'sess-mirror', shard: [0, 1] } });
    await waitFor(async () => mirror()?.state === 'connected', {
      timeoutMs: 2000,
      label: 'mirror connected',
    });
    const connected = mirror();
    assert.equal(connected?.enabled, 1);
    assert.ok(connected?.connected_at);
    assert.equal(connected?.last_error, null);

    // Same state + same lastError must not cause another DB write.
    await new Promise((resolve) => setTimeout(resolve, 20));
    const updatedAt = connected?.updated_at;
    first.pushMessage({ op: 0, s: 2, t: 'READY', d: { session_id: 'sess-mirror', shard: [0, 1] } });
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(mirror()?.updated_at, updatedAt, 'duplicate connected status must not write again');

    // Disconnect → mirror leaves connected.
    first.close();
    await waitFor(async () => mirror()?.state !== 'connected', {
      timeoutMs: 2000,
      label: 'mirror disconnected',
    });
    assert.equal(mirror()?.enabled, 1);
    assert.notEqual(mirror()?.state, 'connected');

    // Exponential backoff reconnect → READY/RESUMED → mirror connected again.
    await waitFor(async () => sockets.length >= 2, { timeoutMs: 5000, label: 'reconnect socket' });
    const second = sockets[1];
    assert.ok(second);
    second.pushMessage({ op: 10, d: { heartbeat_interval: 60_000 } });
    await waitFor(async () => second.payloads().some((payload) => payload.op === 6), {
      timeoutMs: 2000,
      label: 'resume',
    });
    second.pushMessage({ op: 0, s: 3, t: 'RESUMED', d: {} });
    await waitFor(async () => mirror()?.state === 'connected', {
      timeoutMs: 2000,
      label: 'mirror reconnected',
    });

    // Active stop → mirror reflects disabled (stopped).
    await stopQqRuntime();
    await waitFor(async () => mirror()?.state === 'disabled' && mirror()?.enabled === 0, {
      timeoutMs: 2000,
      label: 'mirror stopped',
    });
  } finally {
    await stopQqRuntime().catch(() => undefined);
    resetQqTransportForTests();
    globalThis.fetch = originalFetch;
    globalThis.WebSocket = originalWebSocket;
    await t.close();
  }
});

test('QQ runtime：未启用不连接，启用后启停 transport，入站消息不因后台任务异常拖垮进程', async () => {
  const t = await createTestApp({ initialized: true });
  const fake = createFakeTransport();
  setQqTransportForTests(fake);
  try {
    const login = await t.client.login('admin', 'test-password-123');
    assert.equal(login.status, 200);

    const offStatus = await startQqRuntime();
    assert.equal(offStatus.running, true);
    assert.equal(offStatus.enabled, false);
    assert.equal(offStatus.transport.state, 'disabled');
    assert.equal(fake.startedCount(), 0, '未启用时不得连接 QQ');
    assert.deepEqual(offStatus.modules, { workflow: false, progress: false });

    updateSettings({ qqBotEnabled: true });
    const onStatus = await restartQqRuntime();
    assert.equal(onStatus.running, true);
    assert.equal(onStatus.enabled, true);
    assert.equal(onStatus.transport.state, 'connected');
    assert.equal(fake.startedCount(), 1);
    assert.equal(fake.stoppedCount(), 1);
    // S9a removed the optional-module shadow layer: the workflow module is a
    // static import, so "armed" is the only honest value once the runtime runs.
    // The progress notifier is armed by the same start path.
    assert.equal(onStatus.modules.workflow, true, 'workflow module is armed when enabled');
    assert.equal(onStatus.modules.progress, true, 'progress notifier is armed when enabled');
    assert.equal(onStatus.realNetworkVerified, false);

    // An incoming message is handled fire-and-forget; the runtime must never be
    // taken down by a background command failure (S9c also covers the case where
    // the DB is already closed by the time the command finishes).
    fake.emit({
      provider: 'official',
      groupOpenId: 'group-1',
      memberOpenId: 'member-1',
      memberRole: 'member',
      messageId: 'msg-1',
      text: '想看 庆余年',
      receivedAt: nowIso(),
      raw: {},
    });
    await new Promise((resolve) => setTimeout(resolve, 20));

    const stateRow = get<{ state: string; enabled: number }>(
      'SELECT state, enabled FROM qq_bot_state WHERE id = 1',
    );
    assert.ok(stateRow);
    assert.equal(stateRow.state, 'connected');
    assert.equal(stateRow.enabled, 1);

    await stopQqRuntime();
    assert.equal(fake.stoppedCount(), 2);
    const stoppedStatus = qqRuntimeStatus();
    assert.equal(stoppedStatus.running, false);
    assert.equal(stoppedStatus.transport.state, 'disabled');
    const stoppedRow = get<{ state: string; enabled: number }>(
      'SELECT state, enabled FROM qq_bot_state WHERE id = 1',
    );
    assert.equal(stoppedRow?.state, 'disabled');
    assert.equal(stoppedRow?.enabled, 0);
  } finally {
    await stopQqRuntime().catch(() => undefined);
    resetQqTransportForTests();
    await t.close();
  }
});
