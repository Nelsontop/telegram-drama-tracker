/**
 * Page-side probes for the official Telegram Web K (tweb) client.
 *
 * Every function in this file is executed **inside the page** through
 * `page.evaluate`. Playwright serializes the function source, so a function may
 * not reference module scope values — helpers must live inside the function body
 * and arguments are passed explicitly. Types are erased by Node's strip-only
 * TypeScript and exist only for the compiler.
 *
 * Evidence for the internal object paths (see `research/` and the proven
 * Windows prototype `tracker.mjs` — removed on 2026-10-27, kept only as
 * historical evidence):
 *   - `window.appImManager.managers` exposes the app managers once signed in.
 *   - `managers.appUsersManager.resolveUsername(username)` resolves a channel.
 *   - `managers.appMessagesManager.getHistory({peerId, limit, offsetId, ...})`
 *     pages history; the old Windows prototype consumed `result.messages`,
 *     `result.isEnd.top` and `result.flood`.
 *   - `window.appDownloadManager.downloadToDisc(options, true)` starts a
 *     Service-Worker-backed stream; it sets `options.downloadId`, which is then
 *     read through `fetch('d/' + downloadId)`.
 * These paths are capability-probed, never assumed. A missing object surfaces
 * as `web_changed` instead of a fake success.
 */

export type AuthSurfaceKind = 'ready' | 'qr' | 'password' | 'loading' | 'unknown';

export interface AuthStateSnapshot {
  kind: AuthSurfaceKind;
  detail: string;
  accountId: string | null;
  accountLabel: string | null;
  hasManagers: boolean;
  hasDownloadManager: boolean;
  hasServiceWorker: boolean;
  qrPresent: boolean;
}

export interface WebCapabilities {
  url: string;
  title: string;
  hasAppImManager: boolean;
  hasManagers: boolean;
  hasUsersManager: boolean;
  hasMessagesManager: boolean;
  hasResolveUsername: boolean;
  hasGetHistory: boolean;
  hasGetMessageByPeer: boolean;
  hasDialogsStorage: boolean;
  hasChatsManager: boolean;
  hasDownloadManager: boolean;
  hasServiceWorkerSupport: boolean;
  hasServiceWorkerActive: boolean;
  hasQrCanvas: boolean;
  hasPasswordInput: boolean;
}

export interface BuildAssets {
  scripts: string[];
  title: string;
  manifest: string | null;
}

export interface QrExtracted {
  dataUrl: string;
  width: number;
  height: number;
}

export type PageFailureCode =
  | 'no_capability'
  | 'not_found'
  | 'forbidden'
  | 'flood_wait'
  | 'network'
  | 'message_deleted'
  | 'message_not_loaded'
  | 'attachment_unavailable'
  | 'unsupported'
  | 'cancelled'
  | 'resolve_error'
  | 'web_changed'
  | 'unknown';

export interface PageFailure {
  ok: false;
  code: PageFailureCode;
  reason: string;
  floodWaitSeconds?: number;
}

export interface ResolveChannelArg {
  username: string | null;
  numericId: number | null;
}

export interface ResolvedChannel {
  kind: string;
  peerId: string;
  title: string;
  username: string | null;
}

export type ResolveChannelResult = { ok: true; channel: ResolvedChannel } | PageFailure;

export interface ChannelRow {
  channelKey: string;
  title: string;
  username: string | null;
  accessible: boolean;
  reason: string | null;
}

export type ListChannelsResult =
  | { ok: true; channels: ChannelRow[]; source: 'dialogs' | 'dom' }
  | PageFailure;

export interface PeerHeadArg {
  peerId: number;
}

/**
 * 服务端对话头部（`messages.getPeerDialogs`）。探针不得抛异常：能力缺失、超时、
 * 返回形状不认识一律 `{ok:false}`，由调用方保持旧行为。
 */
export type PeerHeadResult =
  | { ok: true; topMessage: number | null; pts: number | null; reason?: undefined }
  | { ok: false; reason: string; topMessage?: undefined; pts?: undefined };

export interface ScanArg {
  peerId: string;
  limit: number;
  offsetId: number;
  cachePrefix: string;
}

export interface SearchArg extends ScanArg {
  /** Non-empty keyword; `inputFilter` + `searchType:'uncached'` are added by the probe. */
  query: string;
}

export interface ScanAttachmentRow {
  attachmentKey: string;
  fileName: string;
  sizeBytes: number | null;
  mimeType: string | null;
  /*
   * 实测媒体元数据（圆视频/动图/纯文件/图片各按自己的规则给值，判不出来一律 null）。
   * 可选是因为这些 row 也被测试与老调用方手工构造；缺字段与 null 等价。
   */
  width?: number | null;
  height?: number | null;
  durationSeconds?: number | null;
  videoCodec?: string | null;
}

export interface ScanMessageRow {
  mid: number;
  id: number | null;
  text: string;
  date: number | null;
  attachments: ScanAttachmentRow[];
}

export type ScanMessageSource = 'messages' | 'history';

export type ScanResult =
  | {
      ok: true;
      rows: ScanMessageRow[];
      count: number;
      isEndTop: boolean;
      firstMid: number | null;
      lastMid: number | null;
      /** Which return shape of `getHistory` supplied the message objects. */
      source: ScanMessageSource;
      /** Number of mids the page returned in `result.history` (0 for the legacy `messages` path). */
      historyCount: number;
      /** History mids for which `getMessageByPeer` produced no message. */
      missingCount: number;
    }
  | PageFailure;

export interface StartDownloadArg {
  peerId: string;
  mid: number;
  cachePrefix: string;
  preferredFileName: string | null;
}

export type StartDownloadResult =
  | {
      ok: true;
      downloadId: string;
      attachmentKey: string;
      fileName: string;
      totalBytes: number | null;
      mimeType: string | null;
    }
  | PageFailure;

export type DownloadBatchResult =
  | { ok: true; done: boolean; base64: string; size: number }
  | PageFailure;

export type PasswordSubmitResult = { ok: true; method: string } | PageFailure;

export interface AuthErrorProbe {
  text: string | null;
}

/** Detect the current authorization surface and the account identity. */
export async function snapshotAuthState(): Promise<AuthStateSnapshot> {
  const isObj = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null;
  const asText = (value: unknown): string => (typeof value === 'string' ? value : '');

  const w = window as unknown as {
    appImManager?: { managers?: Record<string, unknown> };
    appDownloadManager?: Record<string, unknown>;
  };
  const managers = w.appImManager?.managers;
  const doc = document;
  const bodyText = doc.body ? (doc.body.innerText || '').slice(0, 6000) : '';
  const passwordInputs = Array.from(
    doc.querySelectorAll('input[type="password"]'),
  ) as HTMLInputElement[];
  const visiblePassword = passwordInputs.find(
    (element) => element.offsetParent !== null || element.getClientRects().length > 0,
  );
  const qrCanvas = doc.querySelector(
    'canvas.qr-canvas, canvas[class*="qr"], .qr-container canvas, #qr-canvas, .card-qr canvas',
  ) as HTMLCanvasElement | null;
  const qrImage = doc.querySelector(
    '.qr-container img[src^="data:image"], img.qr-image, .card-qr img[src^="data:image"]',
  ) as HTMLImageElement | null;
  const authPage = doc.querySelector(
    '.page-sign, .sign-container, .auth-pages, .page-auth, .card-qr, .card-password',
  );

  const usersManager = isObj(managers?.appUsersManager) ? managers.appUsersManager : undefined;
  const messagesManager = isObj(managers?.appMessagesManager)
    ? managers.appMessagesManager
    : undefined;
  const getHistory =
    messagesManager && typeof messagesManager.getHistory === 'function'
      ? (messagesManager.getHistory as unknown as (...args: unknown[]) => unknown)
      : undefined;
  const hasManagers = Boolean(managers);
  const hasUsersManager = Boolean(usersManager);
  const hasMessagesManager = Boolean(messagesManager);
  const ready = hasManagers && hasUsersManager && hasMessagesManager && Boolean(getHistory);

  let accountId: string | null = null;
  let accountLabel: string | null = null;
  if (ready) {
    try {
      const rootScope = isObj(managers?.rootScope) ? managers.rootScope : undefined;
      const myId = rootScope?.myId;
      // In current builds `rootScope.myId` can be a worker proxy function rather
      // than the numeric id; only accept a real scalar and otherwise fall back to
      // the (asynchronously proxied) `appUsersManager.getSelf`.
      const myIdText =
        typeof myId === 'number'
          ? String(myId)
          : typeof myId === 'string' && /^-?\d+$/.test(myId)
            ? myId
            : null;
      let user: unknown;
      if (myIdText) {
        accountId = myIdText;
        const getUser =
          usersManager && typeof usersManager.getUser === 'function'
            ? (usersManager.getUser as unknown as (id: unknown) => unknown)
            : undefined;
        if (getUser) user = await getUser.call(usersManager, myId);
      }
      if (
        !isObj(user) &&
        usersManager &&
        typeof usersManager.getSelf === 'function'
      ) {
        const getSelf = usersManager.getSelf as unknown as () => unknown;
        user = await getSelf.call(usersManager);
        if (isObj(user) && user.id !== undefined && user.id !== null) {
          accountId = String(user.id);
        }
      }
      if (isObj(user)) {
        const username = asText(user.username);
        const fullName = `${asText(user.first_name)} ${asText(user.last_name)}`.trim();
        accountLabel = username ? `@${username}` : fullName || null;
      }
    } catch {
      accountId = null;
      accountLabel = null;
    }
  }

  const serviceWorker = navigator.serviceWorker;
  const hasServiceWorker = Boolean(serviceWorker && serviceWorker.controller);
  const downloadManager = w.appDownloadManager ?? (isObj(managers) ? managers.appDownloadManager : undefined);
  const hasDownloadManager = Boolean(
    isObj(downloadManager) && typeof downloadManager.downloadToDisc === 'function',
  );
  const qrPresent = Boolean(
    (qrCanvas &&
      qrCanvas.width > 0 &&
      qrCanvas.height > 0 &&
      (qrCanvas.offsetParent !== null || qrCanvas.getClientRects().length > 0)) ||
      (qrImage && qrImage.getClientRects().length > 0),
  );

  let kind: AuthSurfaceKind;
  if (ready) {
    kind = 'ready';
  } else if (visiblePassword) {
    kind = 'password';
  } else if (qrPresent || /扫码登录\s*Telegram|Log in by QR Code|Scan this QR code/i.test(bodyText)) {
    kind = 'qr';
  } else if (!bodyText.trim()) {
    kind = 'loading';
  } else if (authPage) {
    kind = 'unknown';
  } else {
    kind = 'loading';
  }

  const markers: string[] = [];
  if (hasManagers) markers.push('appImManager.managers');
  if (visiblePassword) markers.push('password-input');
  if (qrCanvas) markers.push('qr-canvas');
  if (qrImage) markers.push('qr-image');
  if (authPage) markers.push('auth-page');
  const detail =
    `url=${location.href}; kind=${kind}; markers=${markers.join(',') || 'none'}; ` +
    `body=${JSON.stringify(bodyText.replace(/\s+/g, ' ').slice(0, 120))}`;

  return {
    kind,
    detail,
    accountId,
    accountLabel,
    hasManagers,
    hasDownloadManager,
    hasServiceWorker,
    qrPresent,
  };
}

/** Extract the currently rendered login QR as a data URL (canvas, image or SVG). */
export function extractQrDataUrl(): QrExtracted | null {
  const doc = document;
  const canvases = Array.from(
    doc.querySelectorAll(
      'canvas.qr-canvas, canvas[class*="qr"], .qr-container canvas, #qr-canvas, .card-qr canvas',
    ),
  ) as HTMLCanvasElement[];
  const visible = (element: Element): boolean =>
    element.getClientRects().length > 0 || (element as HTMLElement).offsetParent !== null;
  // Prefer a visible QR canvas; the login page may keep a hidden one around.
  const ordered = canvases.filter(visible).concat(canvases.filter((canvas) => !visible(canvas)));
  for (const canvas of ordered) {
    if (!canvas.width || !canvas.height) continue;
    try {
      const dataUrl = canvas.toDataURL('image/png');
      if (dataUrl.startsWith('data:image/') && dataUrl.length > 200) {
        return { dataUrl, width: canvas.width, height: canvas.height };
      }
    } catch {
      /* tainted canvas / detached node: try the next candidate */
    }
  }

  const images = Array.from(
    doc.querySelectorAll('.qr-container img, img.qr-image, .card-qr img'),
  ) as HTMLImageElement[];
  const orderedImages = images
    .filter(visible)
    .concat(images.filter((image) => !visible(image)));
  for (const image of orderedImages) {
    const src = image.src || image.getAttribute('src') || '';
    if (src.startsWith('data:image/') && src.length > 200) {
      return { dataUrl: src, width: image.naturalWidth || 0, height: image.naturalHeight || 0 };
    }
  }

  const svgs = Array.from(doc.querySelectorAll('.qr-container svg, svg.qr, .card-qr svg'));
  for (const svg of svgs) {
    const outer = svg.outerHTML;
    if (outer.length <= 200) continue;
    try {
      const bytes = new TextEncoder().encode(outer);
      let binary = '';
      for (let offset = 0; offset < bytes.length; offset += 32768) {
        binary += String.fromCharCode(...bytes.subarray(offset, offset + 32768));
      }
      return { dataUrl: `data:image/svg+xml;base64,${btoa(binary)}`, width: 0, height: 0 };
    } catch {
      /* keep looking */
    }
  }

  return null;
}

/** Observable build assets; hashed bundle names form the adapter build fingerprint. */
export function readBuildAssets(): BuildAssets {
  const scripts = Array.from(document.querySelectorAll('script[src]'))
    .map((element) => element.getAttribute('src') || '')
    .filter((src) => src.length > 0)
    .sort();
  const manifestLink = document.querySelector('link[rel="manifest"]');
  return {
    scripts,
    title: document.title || '',
    manifest: manifestLink ? manifestLink.getAttribute('href') : null,
  };
}

/** Full capability probe of the page-internal Telegram Web objects. */
export function readWebCapabilities(): WebCapabilities {
  const isObj = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null;
  const w = window as unknown as {
    appImManager?: { managers?: Record<string, unknown> };
    appDownloadManager?: Record<string, unknown>;
  };
  const managers = w.appImManager?.managers;
  const usersManager = isObj(managers?.appUsersManager) ? managers.appUsersManager : undefined;
  const messagesManager = isObj(managers?.appMessagesManager)
    ? managers.appMessagesManager
    : undefined;
  const chatsManager = isObj(managers?.appChatsManager) ? managers.appChatsManager : undefined;
  const dialogsStorage =
    (messagesManager && messagesManager.dialogsStorage) ||
    (isObj(managers) ? managers.dialogsStorage : undefined);
  const downloadManager =
    w.appDownloadManager ??
    (isObj(managers) ? managers.appDownloadManager : undefined);
  const serviceWorker = navigator.serviceWorker;
  return {
    url: location.href,
    title: document.title || '',
    hasAppImManager: Boolean(w.appImManager),
    hasManagers: Boolean(managers),
    hasUsersManager: Boolean(usersManager),
    hasMessagesManager: Boolean(messagesManager),
    hasResolveUsername: Boolean(
      usersManager && typeof usersManager.resolveUsername === 'function',
    ),
    hasGetHistory: Boolean(messagesManager && typeof messagesManager.getHistory === 'function'),
    hasGetMessageByPeer: Boolean(
      messagesManager && typeof messagesManager.getMessageByPeer === 'function',
    ),
    hasDialogsStorage: Boolean(dialogsStorage),
    hasChatsManager: Boolean(chatsManager && typeof chatsManager.getChat === 'function'),
    hasDownloadManager: Boolean(
      isObj(downloadManager) && typeof downloadManager.downloadToDisc === 'function',
    ),
    hasServiceWorkerSupport: Boolean(serviceWorker),
    hasServiceWorkerActive: Boolean(serviceWorker && serviceWorker.controller),
    hasQrCanvas: Boolean(
      document.querySelector(
        'canvas.qr-canvas, canvas[class*="qr"], .qr-container canvas, #qr-canvas, .card-qr canvas',
      ),
    ),
    hasPasswordInput: Boolean(document.querySelector('input[type="password"]')),
  };
}

/** Resolve a username or numeric channel id through the page's manager objects. */
export async function resolveChannelInPage(arg: ResolveChannelArg): Promise<ResolveChannelResult> {
  const isObj = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null;
  const asText = (value: unknown): string => (typeof value === 'string' ? value : '');
  const fail = (code: PageFailureCode, reason: string): PageFailure => ({ ok: false, code, reason });

  const w = window as unknown as {
    appImManager?: { managers?: Record<string, unknown> };
  };
  const managers = w.appImManager?.managers;
  if (!isObj(managers)) {
    return fail(
      'no_capability',
      '页面管理器 appImManager.managers 尚未就绪（浏览器未登录或 Telegram Web 未加载完成）',
    );
  }
  const usersManager = isObj(managers.appUsersManager) ? managers.appUsersManager : undefined;
  const chatsManager = isObj(managers.appChatsManager) ? managers.appChatsManager : undefined;
  const peersManager = isObj(managers.appPeersManager) ? managers.appPeersManager : undefined;

  if (arg.numericId !== null && arg.numericId !== undefined) {
    const numeric = Number(arg.numericId);
    if (!Number.isFinite(numeric) || numeric === 0) {
      return fail('not_found', `无法识别的频道数字标识：${String(arg.numericId)}`);
    }
    const peerId = numeric < 0 ? numeric : -numeric;
    const chatId = String(-peerId);
    try {
      // This build proxies manager methods to a worker (thenable return values),
      // so both lookups must be awaited before inspecting `.title`/`.username`.
      let chat: unknown;
      const getChat =
        chatsManager && typeof chatsManager.getChat === 'function'
          ? (chatsManager.getChat as unknown as (id: string) => unknown)
          : undefined;
      if (getChat) chat = await getChat.call(chatsManager, chatId);
      if (!isObj(chat)) {
        const getPeer =
          peersManager && typeof peersManager.getPeer === 'function'
            ? (peersManager.getPeer as unknown as (peerIdValue: number) => unknown)
            : undefined;
        if (getPeer) chat = await getPeer.call(peersManager, peerId);
      }
      if (isObj(chat)) {
        const kind = asText(chat._) || 'channel';
        const username = asText(chat.username) || null;
        const title = asText(chat.title) || username || String(numeric);
        return { ok: true, channel: { kind, peerId: String(peerId), title, username } };
      }
    } catch (error) {
      return fail(
        'resolve_error',
        `读取数字频道标识失败：${String((error as Error)?.message ?? error)}`,
      );
    }
    return fail(
      'not_found',
      `页面会话中找不到 id=${numeric} 的频道（可能未加载、已删除或当前账号不可见）`,
    );
  }

  const username = asText(arg.username).replace(/^@/, '');
  if (!username) return fail('not_found', '频道用户名为空');
  if (
    !usersManager ||
    typeof usersManager.resolveUsername !== 'function'
  ) {
    return fail(
      'no_capability',
      '页面管理器缺少 appUsersManager.resolveUsername，无法解析频道用户名',
    );
  }
  try {
    const resolve = usersManager.resolveUsername as unknown as (
      name: string,
    ) => Promise<unknown>;
    const peer = await resolve.call(usersManager, username);
    if (!isObj(peer)) return fail('not_found', `未找到 @${username} 对应的频道或账号`);
    const kind = asText(peer._) || 'unknown';
    const rawId = peer.id;
    const numericId =
      typeof rawId === 'number' ? rawId : Number.parseInt(String(rawId ?? ''), 10);
    const peerId = Number.isFinite(numericId) && numericId !== 0 ? -Math.abs(numericId) : 0;
    const usernameValue = asText(peer.username) || (kind === 'channel' ? username : null);
    const title =
      asText(peer.title) ||
      [asText(peer.first_name), asText(peer.last_name)].filter(Boolean).join(' ') ||
      username ||
      String(rawId ?? '');
    return { ok: true, channel: { kind, peerId: String(peerId), title, username: usernameValue } };
  } catch (error) {
    return fail(
      'resolve_error',
      `解析 @${username} 失败：${String((error as Error)?.message ?? error)}`,
    );
  }
}

/**
 * Best-effort channel enumeration.
 *
 * Current Web K builds no longer expose `dialogsStorage.getFolderDialogs` (it is
 * `undefined`), and manager methods are proxied to a worker so `getChat` /
 * `getPeer` return thenables that must be awaited. Preferred source when the
 * legacy dialogs API exists is still the app's own dialog storage; otherwise the
 * rendered chat list DOM (`[data-peer-id]`) is used and each entry is enriched
 * through the awaited manager lookups. When neither source yields a channel the
 * caller must surface `web_changed` — never an empty "success".
 */
export async function listChannelsInPage(): Promise<ListChannelsResult> {
  const isObj = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null;
  const asText = (value: unknown): string => (typeof value === 'string' ? value : '');
  const fail = (code: PageFailureCode, reason: string): PageFailure => ({ ok: false, code, reason });

  const w = window as unknown as {
    appImManager?: { managers?: Record<string, unknown> };
  };
  const managers = w.appImManager?.managers;
  if (!isObj(managers)) {
    return fail('no_capability', '页面管理器 appImManager.managers 尚未就绪，无法列出频道');
  }
  const messagesManager = isObj(managers.appMessagesManager)
    ? managers.appMessagesManager
    : undefined;
  const chatsManager = isObj(managers.appChatsManager) ? managers.appChatsManager : undefined;
  const peersManager = isObj(managers.appPeersManager) ? managers.appPeersManager : undefined;

  const lookupChat = async (peerId: number): Promise<Record<string, unknown> | null> => {
    const chatId = String(-peerId);
    const getChat =
      chatsManager && typeof chatsManager.getChat === 'function'
        ? (chatsManager.getChat as unknown as (id: string) => unknown)
        : undefined;
    if (getChat) {
      try {
        const chat = await getChat.call(chatsManager, chatId);
        if (isObj(chat)) return chat;
      } catch {
        /* fall through to the peers manager */
      }
    }
    const getPeer =
      peersManager && typeof peersManager.getPeer === 'function'
        ? (peersManager.getPeer as unknown as (peerIdValue: number) => unknown)
        : undefined;
    if (getPeer) {
      try {
        const peer = await getPeer.call(peersManager, peerId);
        if (isObj(peer)) return peer;
      } catch {
        /* no lookup available for this peer */
      }
    }
    return null;
  };

  const channels: ChannelRow[] = [];
  const seen = new Set<string>();
  const push = (row: ChannelRow): void => {
    if (!row.channelKey || seen.has(row.channelKey)) return;
    seen.add(row.channelKey);
    channels.push(row);
  };

  const describeChannel = (
    chat: Record<string, unknown>,
    peerId: number,
    fallbackTitle: string,
  ): ChannelRow | null => {
    const kind = asText(chat._);
    if (kind && kind !== 'channel') return null;
    const flags = isObj(chat.pFlags) ? chat.pFlags : {};
    const accessible = !flags.left && !flags.kicked && !flags.restricted;
    const username = asText(chat.username) || null;
    return {
      channelKey: username || `id:${peerId}`,
      title: asText(chat.title) || username || fallbackTitle,
      username,
      accessible,
      reason: accessible ? null : '频道不可访问（未加入、已被移出或受限）',
    };
  };

  const stores: Record<string, unknown>[] = [];
  if (messagesManager && isObj(messagesManager.dialogsStorage)) {
    stores.push(messagesManager.dialogsStorage);
  }
  if (isObj(managers.dialogsStorage)) stores.push(managers.dialogsStorage);

  let sawDialogsApi = false;
  for (const store of stores) {
    if (typeof store.getFolderDialogs !== 'function') continue;
    sawDialogsApi = true;
    const getFolderDialogs = store.getFolderDialogs as unknown as (folderId: number) => unknown;
    for (const folderId of [0, 1]) {
      let dialogs: unknown[] = [];
      try {
        const value = await getFolderDialogs.call(store, folderId);
        dialogs = Array.isArray(value) ? value : [];
      } catch {
        continue;
      }
      for (const dialog of dialogs) {
        try {
          if (!isObj(dialog)) continue;
          const rawPeerId = String(dialog.peerId ?? '');
          const peerId = Number(rawPeerId);
          if (!Number.isFinite(peerId) || peerId >= 0) continue; // channels have negative peer ids
          const chat = await lookupChat(peerId);
          if (!chat) continue;
          const row = describeChannel(chat, peerId, rawPeerId);
          if (row) push(row);
        } catch {
          /* skip malformed dialog */
        }
      }
    }
    if (channels.length > 0) return { ok: true, channels, source: 'dialogs' };
  }

  const nodes = Array.from(
    document.querySelectorAll(
      '#column-left [data-peer-id], .chatlist .chat[data-peer-id], .chat-list .chat[data-peer-id], .chat-item[data-peer-id]',
    ),
  );
  for (const node of nodes) {
    try {
      const rawPeerId = node.getAttribute('data-peer-id') || '';
      const peerId = Number(rawPeerId);
      if (!Number.isFinite(peerId) || peerId >= 0) continue;
      const titleNode = node.querySelector(
        '.peer-title, .user-title, .peer-title-inner, .dialog-title',
      );
      const domTitle = (titleNode ? titleNode.textContent : node.textContent || '').trim();
      const chat = await lookupChat(peerId);
      if (chat) {
        const row = describeChannel(chat, peerId, domTitle || rawPeerId);
        if (row) push(row);
        continue;
      }
      if (!domTitle) continue;
      push({
        channelKey: `id:${peerId}`,
        title: domTitle,
        username: null,
        accessible: true,
        reason: '来自页面聊天列表（未通过内部对象验证用户名与访问权限）',
      });
    } catch {
      /* skip malformed node */
    }
  }

  if (channels.length === 0) {
    return fail(
      'no_capability',
      `无法列出频道：${sawDialogsApi ? 'dialogsStorage.getFolderDialogs 存在但未返回可读频道' : '当前 Web 构建已无 dialogsStorage.getFolderDialogs'}，` +
        `且聊天列表 DOM 中没有可解析的 data-peer-id 条目（Web 构建可能已变更或页面未渲染）`,
    );
  }
  return { ok: true, channels, source: 'dom' };
}

/**
 * Read the server-side dialog head for one peer.
 *
 * The page's `appMessagesManager.getHistory` serves a local view that can stop
 * advancing while the account and the server are healthy (2026-11-12 `luolimeimei`
 * freeze). `messages.getPeerDialogs.top_message` is the authoritative head, so the
 * scanner compares the two before trusting an `offsetId: 0` page.
 *
 * Call shape is taken from the measured probe (`artifacts/diagnosis/head-freeze-20261112-190451/probe.mjs`):
 * `access_hash` comes from the awaited `appChatsManager.getChat` (thenable in this
 * build) and the peer is wrapped as `{_: 'inputDialogPeer', peer: inputPeerChannel}`.
 * The raw `inputPeerChannel` form is kept as a fallback because the wrapper is not
 * part of a documented contract.
 *
 * Never throws: any missing capability, timeout or unrecognised shape is `ok:false`.
 */
export async function readPeerHeadInPage(arg: PeerHeadArg): Promise<PeerHeadResult> {
  const isObj = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null;
  const fail = (reason: string): PeerHeadResult => ({ ok: false, reason });
  const callWithTimeout = (run: () => Promise<unknown>, ms: number): Promise<unknown> =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`页面调用超时（${ms}ms）`)), ms);
      run().then(
        (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        (error) => {
          clearTimeout(timer);
          reject(error);
        },
      );
    });

  try {
    const w = window as unknown as {
      appImManager?: { managers?: Record<string, unknown> };
    };
    const managers = w.appImManager?.managers;
    if (!isObj(managers)) {
      return fail('页面管理器 appImManager.managers 尚未就绪，无法读取频道头部');
    }
    const api = isObj(managers.apiManager) ? managers.apiManager : undefined;
    const invokeApi =
      api && typeof api.invokeApi === 'function'
        ? (api.invokeApi as unknown as (
            method: string,
            params: Record<string, unknown>,
          ) => unknown)
        : undefined;
    if (!api || !invokeApi) {
      return fail('页面缺少 managers.apiManager.invokeApi，无法读取服务端频道头部');
    }

    const peerId = Number(arg.peerId);
    if (!Number.isFinite(peerId) || peerId === 0) {
      return fail(`无法识别的频道 peerId：${String(arg.peerId)}`);
    }
    const channelId = Math.abs(peerId);

    const chatsManager = isObj(managers.appChatsManager) ? managers.appChatsManager : undefined;
    const peersManager = isObj(managers.appPeersManager) ? managers.appPeersManager : undefined;
    let chat: unknown = null;
    const getChat =
      chatsManager && typeof chatsManager.getChat === 'function'
        ? (chatsManager.getChat as unknown as (id: string) => unknown)
        : undefined;
    if (getChat) {
      try {
        // Worker-proxied manager: the return value is a thenable in this build.
        chat = await getChat.call(chatsManager, String(channelId));
      } catch {
        chat = null;
      }
    }
    if (!isObj(chat)) {
      const getPeer =
        peersManager && typeof peersManager.getPeer === 'function'
          ? (peersManager.getPeer as unknown as (peerIdValue: number) => unknown)
          : undefined;
      if (getPeer) {
        try {
          chat = await getPeer.call(peersManager, peerId);
        } catch {
          chat = null;
        }
      }
    }
    if (!isObj(chat)) {
      return fail(`页面会话中读不到频道 chat 对象（peerId=${peerId}）`);
    }
    const accessHash = chat.access_hash;
    if (accessHash === undefined || accessHash === null || accessHash === '') {
      return fail(`频道 chat 对象缺少 access_hash（peerId=${peerId}）`);
    }

    const inputPeer = { _: 'inputPeerChannel', channel_id: channelId, access_hash: accessHash };
    const peerForms: Record<string, unknown>[][] = [
      [{ _: 'inputDialogPeer', peer: inputPeer }],
      [inputPeer],
    ];
    let lastError = '';
    for (const peers of peerForms) {
      let result: unknown;
      try {
        result = await callWithTimeout(
          () => invokeApi.call(api, 'messages.getPeerDialogs', { peers }) as Promise<unknown>,
          8000,
        );
      } catch (error) {
        lastError = `messages.getPeerDialogs 调用失败：${String((error as Error)?.message ?? error)}`;
        continue;
      }
      if (!isObj(result)) {
        lastError = 'messages.getPeerDialogs 返回了无法识别的结果';
        continue;
      }
      const dialogs = Array.isArray(result.dialogs) ? (result.dialogs as unknown[]) : [];
      const dialog = dialogs.find((item) => isObj(item));
      if (!isObj(dialog)) {
        lastError = `messages.getPeerDialogs 未返回该频道的 dialog（peerId=${peerId}）`;
        continue;
      }
      const topMessage = Number(dialog.top_message);
      const pts = Number(dialog.pts);
      return {
        ok: true,
        // top_message = 0 表示空对话，等同于「头部未知」，交由判定层保持旧行为。
        topMessage: Number.isFinite(topMessage) && topMessage > 0 ? topMessage : null,
        pts: Number.isFinite(pts) ? pts : null,
      };
    }
    return fail(lastError || 'messages.getPeerDialogs 调用失败');
  } catch (error) {
    return fail(`读取服务端频道头部失败：${String((error as Error)?.message ?? error)}`);
  }
}

/** Page one screen of channel history and cache the raw messages for downloads. */
export async function scanMessagesInPage(arg: ScanArg): Promise<ScanResult> {
  const isObj = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null;
  const fail = (code: PageFailureCode, reason: string): PageFailure => ({ ok: false, code, reason });

  const w = window as unknown as {
    appImManager?: { managers?: Record<string, unknown> };
    __dramaAdapterMessages?: Map<string, unknown>;
  };
  const managers = w.appImManager?.managers;
  if (!isObj(managers)) {
    return fail('no_capability', '页面管理器 appImManager.managers 尚未就绪，无法扫描消息');
  }
  const messagesManager = isObj(managers.appMessagesManager)
    ? managers.appMessagesManager
    : undefined;
  if (!messagesManager || typeof messagesManager.getHistory !== 'function') {
    return fail('no_capability', '页面管理器缺少 appMessagesManager.getHistory，无法扫描消息');
  }

  const peerId = Number(arg.peerId);
  if (!Number.isFinite(peerId)) return fail('no_capability', `无效的频道 peerId：${arg.peerId}`);

  let result: unknown;
  try {
    const getHistory = messagesManager.getHistory as unknown as (
      options: Record<string, unknown>,
    ) => Promise<unknown>;
    result = await getHistory.call(messagesManager, {
      peerId,
      limit: arg.limit,
      offsetId: arg.offsetId,
    });
  } catch (error) {
    return fail('unknown', `读取频道历史失败：${String((error as Error)?.message ?? error)}`);
  }
  if (!isObj(result)) return fail('unknown', '读取频道历史返回了无法识别的结果');

  if (isObj(result.flood)) {
    const flood = result.flood;
    const seconds =
      Number(flood.seconds) ||
      Number(flood.wait) ||
      Number(flood.remaining) ||
      Number(flood.next_rate) ||
      0;
    return {
      ...fail('flood_wait', 'Telegram 限制搜索频率，请稍后重试'),
      floodWaitSeconds: seconds || 60,
    };
  }

  // Two return shapes exist across official Web K builds:
  //  - older/search builds return full message objects in `result.messages`;
  //  - the current build returns only mids in `result.history` for non-search
  //    history paging, and message objects must be resolved per mid through the
  //    (asynchronously proxied) `appMessagesManager.getMessageByPeer`.
  // Treating the second shape as "empty" is what previously produced a silent
  // 0-message "success", so it is handled explicitly and fails closed instead.
  const messageMid = (value: unknown): number | null => {
    if (!isObj(value)) return null;
    const mid = Number(value.mid);
    return Number.isFinite(mid) ? mid : null;
  };

  const legacyMessages = Array.isArray(result.messages) ? (result.messages as unknown[]) : [];
  const historyEntries = Array.isArray(result.history) ? (result.history as unknown[]) : [];
  let rawMessages: unknown[] = [];
  let pageMids: number[] = [];
  let messageSource: ScanMessageSource = 'messages';
  let historyCount = 0;
  let missingCount = 0;

  if (legacyMessages.length > 0) {
    // Legacy/search build: message objects are already present, keep using them.
    rawMessages = legacyMessages;
    pageMids = legacyMessages
      .map(messageMid)
      .filter((mid): mid is number => mid !== null);
  } else if (historyEntries.length > 0) {
    messageSource = 'history';
    const mids: number[] = [];
    for (const entry of historyEntries) {
      // Some builds store `"<peerId>_<mid>"` strings instead of numeric mids.
      const raw = String(entry);
      const tail = raw.includes('_') ? (raw.split('_').pop() ?? '') : raw;
      const mid = Number(tail);
      if (Number.isFinite(mid)) mids.push(mid);
    }
    historyCount = mids.length;

    const getMessageByPeer =
      messagesManager && typeof messagesManager.getMessageByPeer === 'function'
        ? (messagesManager.getMessageByPeer as unknown as (
            peerIdValue: number,
            mid: number,
          ) => unknown)
        : undefined;
    if (!getMessageByPeer) {
      return fail(
        'no_capability',
        `当前 Web 构建的历史分页只返回 ${historyCount} 个消息 mid，但页面管理器缺少 ` +
          'appMessagesManager.getMessageByPeer，无法组装消息（Web 构建可能变更）',
      );
    }

    const collected: unknown[] = [];
    let thrownCount = 0;
    const concurrency = 8;
    for (let start = 0; start < mids.length; start += concurrency) {
      const slice = mids.slice(start, start + concurrency);
      const settled = await Promise.all(
        slice.map(async (mid) => {
          try {
            // This build proxies manager methods to a worker: the return value is
            // a thenable, so it must be awaited before checking `.media`.
            const message = await getMessageByPeer.call(messagesManager, peerId, mid);
            return { message: isObj(message) ? message : null, error: null as string | null };
          } catch (error) {
            return {
              message: null,
              error: String((error as Error)?.message ?? error),
            };
          }
        }),
      );
      for (const item of settled) {
        if (item.message) collected.push(item.message);
        else {
          missingCount += 1;
          if (item.error) thrownCount += 1;
        }
      }
    }

    if (collected.length === 0) {
      // Never report "0 messages scanned" as success when the page told us the
      // history is non-empty: that is exactly the silent-fake-success regression.
      const failCode: PageFailureCode = thrownCount > 0 ? 'network' : 'web_changed';
      return fail(
        failCode,
        `读取频道历史返回 ${historyCount} 个 mid，但逐条 getMessageByPeer ` +
          (thrownCount > 0
            ? `全部失败（${thrownCount} 次异常）`
            : '一条消息都取不到') +
          '；拒绝把 0 条当成扫描成功（历史数量 ' +
          historyCount +
          '，页面可能已重载或 Web 内部对象已变更）',
      );
    }

    rawMessages = collected;
    // Keep the page order for the pagination cursor, including mids that failed
    // to resolve (a partial page must still advance instead of looping).
    pageMids = mids;
  }

  if (!w.__dramaAdapterMessages) w.__dramaAdapterMessages = new Map<string, unknown>();
  const cache = w.__dramaAdapterMessages;

  /*
   * 实测媒体元数据（分辨率/时长/编码）。必须定义在本函数体内：Playwright 只序列化
   * 这个函数，模块作用域的符号在页面里是 undefined（同 `isObj`/`fail`）。
   *
   * 规则（对应 `document.attributes` 的一手事实）：
   *  - `documentAttributeVideo` 且不是圆视频 → w/h/duration/video_codec；
   *  - `documentAttributeImageSize`（图片）→ 只有 w/h；
   *  - `documentAttributeAnimated`（动图/无声 webm）或圆视频 → 四字段全 null：它们不是
   *    剧集画质的依据，但附件本身照常返回（不许因此丢消息）；
   *  - 纯文件名文档（.mkv/.ts 这类）→ 四字段全 null，不报错。
   * 数值只接受有限正数并取整：Telegram 对未知尺寸会填 0，0 必须输出 null。
   */
  const mediaMetaOfDocument = (
    doc: Record<string, unknown>,
  ): {
    width: number | null;
    height: number | null;
    durationSeconds: number | null;
    videoCodec: string | null;
  } => {
    const positiveInt = (value: unknown): number | null => {
      if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return null;
      const truncated = Math.trunc(value);
      return truncated > 0 ? truncated : null;
    };
    const empty = {
      width: null as number | null,
      height: null as number | null,
      durationSeconds: null as number | null,
      videoCodec: null as string | null,
    };
    const attributes = Array.isArray(doc.attributes) ? doc.attributes : [];
    let video: Record<string, unknown> | null = null;
    let imageSize: Record<string, unknown> | null = null;
    let animated = false;
    let round = false;
    for (const attribute of attributes) {
      if (!isObj(attribute)) continue;
      if (attribute._ === 'documentAttributeVideo') {
        if (video === null) video = attribute;
        if (attribute.round_message === true) round = true;
      } else if (attribute._ === 'documentAttributeImageSize') {
        if (imageSize === null) imageSize = attribute;
      } else if (attribute._ === 'documentAttributeAnimated') {
        animated = true;
      }
    }
    // `appDocsManager.saveDoc()` 把这些属性提升成了 `document.type`。
    if (doc.type === 'round') round = true;
    if (doc.type === 'gif') animated = true;
    if (round || animated) return empty;
    if (video !== null) {
      const codec = video.video_codec;
      return {
        width: positiveInt(video.w),
        height: positiveInt(video.h),
        durationSeconds: positiveInt(video.duration),
        videoCodec: typeof codec === 'string' && codec.trim() !== '' ? codec.trim() : null,
      };
    }
    if (imageSize !== null) {
      return {
        width: positiveInt(imageSize.w),
        height: positiveInt(imageSize.h),
        durationSeconds: null,
        videoCodec: null,
      };
    }
    return empty;
  };

  const rows: ScanMessageRow[] = [];
  for (const raw of rawMessages) {
    if (!isObj(raw)) continue;
    const mid = Number(raw.mid);
    if (!Number.isFinite(mid)) continue;
    cache.set(`${arg.cachePrefix}:${mid}`, raw);
    for (const key of cache.keys()) {
      if (cache.size <= 4000) break;
      cache.delete(key);
    }

    const media = isObj(raw.media) ? raw.media : null;
    const documentMedia = media && isObj(media.document) ? media.document : null;
    const attachments: ScanAttachmentRow[] = [];
    if (documentMedia) {
      const documentId = documentMedia.id;
      const attributes = Array.isArray(documentMedia.attributes) ? documentMedia.attributes : [];
      let fileName = '';
      const mimeType =
        typeof documentMedia.mime_type === 'string' ? documentMedia.mime_type : null;
      const sizeBytes =
        typeof documentMedia.size === 'number' && Number.isFinite(documentMedia.size)
          ? documentMedia.size
          : null;
      for (const attribute of attributes) {
        if (!isObj(attribute)) continue;
        if (
          attribute._ === 'documentAttributeFilename' &&
          typeof attribute.file_name === 'string'
        ) {
          fileName = attribute.file_name;
        }
      }
      if (!fileName) {
        const extension =
          mimeType === 'video/mp4'
            ? '.mp4'
            : mimeType === 'video/x-matroska'
              ? '.mkv'
              : mimeType === 'video/webm'
                ? '.webm'
                : '';
        fileName = `telegram-${String(documentId ?? mid)}${extension}`;
      }
      attachments.push({
        attachmentKey: String(documentId ?? mid),
        fileName,
        sizeBytes,
        mimeType,
        ...mediaMetaOfDocument(documentMedia),
      });
    }

    rows.push({
      mid,
      id: typeof raw.id === 'number' ? raw.id : null,
      text: typeof raw.message === 'string' ? raw.message : '',
      date: typeof raw.date === 'number' ? raw.date : null,
      attachments,
    });
  }

  const isEnd = result.isEnd;
  const isEndTop = typeof isEnd === 'boolean' ? isEnd : isObj(isEnd) && Boolean(isEnd.top);
  const first = pageMids.length > 0 ? pageMids[0]! : rows.length > 0 ? rows[0]!.mid : null;
  const last =
    pageMids.length > 0 ? pageMids[pageMids.length - 1]! : rows.length > 0 ? rows[rows.length - 1]!.mid : null;
  return {
    ok: true,
    rows,
    count: rows.length,
    isEndTop,
    firstMid: first,
    lastMid: last,
    source: messageSource,
    historyCount,
    missingCount,
  };
}

/**
 * Search one page of channel messages by keyword and cache the raw messages for
 * downloads.
 *
 * This probe is deliberately self-contained (no module-scope helpers): Playwright
 * serialises the function body into the page, so any outer reference would be
 * undefined there. The message/attachment mapping therefore duplicates the shape
 * used by `scanMessagesInPage` on purpose.
 *
 * The known-working Web K call is
 * `getHistory({ peerId, query, inputFilter: {_: 'inputMessagesFilterEmpty'}, searchType: 'uncached', limit, offsetId })`,
 * which returns full message objects in `result.messages`. Unlike the history
 * scan there is no `history`-mid fallback: if the page reports matches
 * (`count > 0`) but yields no message objects, this fails closed instead of
 * reporting a successful empty page.
 */
export async function searchMessagesInPage(arg: SearchArg): Promise<ScanResult> {
  const isObj = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null;
  const fail = (code: PageFailureCode, reason: string): PageFailure => ({ ok: false, code, reason });

  const w = window as unknown as {
    appImManager?: { managers?: Record<string, unknown> };
    __dramaAdapterMessages?: Map<string, unknown>;
  };
  const managers = w.appImManager?.managers;
  if (!isObj(managers)) {
    return fail('no_capability', '页面管理器 appImManager.managers 尚未就绪，无法搜索消息');
  }
  const messagesManager = isObj(managers.appMessagesManager)
    ? managers.appMessagesManager
    : undefined;
  if (!messagesManager || typeof messagesManager.getHistory !== 'function') {
    return fail('no_capability', '页面管理器缺少 appMessagesManager.getHistory，无法搜索消息');
  }

  const peerId = Number(arg.peerId);
  if (!Number.isFinite(peerId)) return fail('no_capability', `无效的频道 peerId：${arg.peerId}`);
  const query = typeof arg.query === 'string' ? arg.query.trim() : '';
  if (!query) return fail('no_capability', '搜索请求缺少关键词，已拒绝空查询');

  let result: unknown;
  try {
    const getHistory = messagesManager.getHistory as unknown as (
      options: Record<string, unknown>,
    ) => Promise<unknown>;
    // `searchType: 'uncached'` is what makes the current Web K build populate
    // `result.messages`; without it search degrades to the cached history shape
    // (mids only) and no message objects are returned. See
    // docs/implementation/diagnostics-0messages.md §2 V5.
    result = await getHistory.call(messagesManager, {
      peerId,
      query,
      inputFilter: { _: 'inputMessagesFilterEmpty' },
      searchType: 'uncached',
      limit: arg.limit,
      offsetId: arg.offsetId,
    });
  } catch (error) {
    return fail('unknown', `搜索频道消息失败：${String((error as Error)?.message ?? error)}`);
  }
  if (!isObj(result)) return fail('unknown', '搜索频道消息返回了无法识别的结果');

  if (isObj(result.flood)) {
    const flood = result.flood;
    const seconds =
      Number(flood.seconds) ||
      Number(flood.wait) ||
      Number(flood.remaining) ||
      Number(flood.next_rate) ||
      0;
    return {
      ...fail('flood_wait', 'Telegram 限制搜索频率，请稍后重试'),
      floodWaitSeconds: seconds || 60,
    };
  }

  const rawCount = Number(result.count);
  const reportedCount = Number.isFinite(rawCount) && rawCount > 0 ? rawCount : 0;
  const countKnown = Number.isFinite(rawCount);
  const rawMessages = Array.isArray(result.messages) ? (result.messages as unknown[]) : [];

  if (!w.__dramaAdapterMessages) w.__dramaAdapterMessages = new Map<string, unknown>();
  const cache = w.__dramaAdapterMessages;

  /*
   * 实测媒体元数据（分辨率/时长/编码）。必须定义在本函数体内：Playwright 只序列化
   * 这个函数，模块作用域的符号在页面里是 undefined（同 `isObj`/`fail`）。
   *
   * 规则（对应 `document.attributes` 的一手事实）：
   *  - `documentAttributeVideo` 且不是圆视频 → w/h/duration/video_codec；
   *  - `documentAttributeImageSize`（图片）→ 只有 w/h；
   *  - `documentAttributeAnimated`（动图/无声 webm）或圆视频 → 四字段全 null：它们不是
   *    剧集画质的依据，但附件本身照常返回（不许因此丢消息）；
   *  - 纯文件名文档（.mkv/.ts 这类）→ 四字段全 null，不报错。
   * 数值只接受有限正数并取整：Telegram 对未知尺寸会填 0，0 必须输出 null。
   */
  const mediaMetaOfDocument = (
    doc: Record<string, unknown>,
  ): {
    width: number | null;
    height: number | null;
    durationSeconds: number | null;
    videoCodec: string | null;
  } => {
    const positiveInt = (value: unknown): number | null => {
      if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return null;
      const truncated = Math.trunc(value);
      return truncated > 0 ? truncated : null;
    };
    const empty = {
      width: null as number | null,
      height: null as number | null,
      durationSeconds: null as number | null,
      videoCodec: null as string | null,
    };
    const attributes = Array.isArray(doc.attributes) ? doc.attributes : [];
    let video: Record<string, unknown> | null = null;
    let imageSize: Record<string, unknown> | null = null;
    let animated = false;
    let round = false;
    for (const attribute of attributes) {
      if (!isObj(attribute)) continue;
      if (attribute._ === 'documentAttributeVideo') {
        if (video === null) video = attribute;
        if (attribute.round_message === true) round = true;
      } else if (attribute._ === 'documentAttributeImageSize') {
        if (imageSize === null) imageSize = attribute;
      } else if (attribute._ === 'documentAttributeAnimated') {
        animated = true;
      }
    }
    // `appDocsManager.saveDoc()` 把这些属性提升成了 `document.type`。
    if (doc.type === 'round') round = true;
    if (doc.type === 'gif') animated = true;
    if (round || animated) return empty;
    if (video !== null) {
      const codec = video.video_codec;
      return {
        width: positiveInt(video.w),
        height: positiveInt(video.h),
        durationSeconds: positiveInt(video.duration),
        videoCodec: typeof codec === 'string' && codec.trim() !== '' ? codec.trim() : null,
      };
    }
    if (imageSize !== null) {
      return {
        width: positiveInt(imageSize.w),
        height: positiveInt(imageSize.h),
        durationSeconds: null,
        videoCodec: null,
      };
    }
    return empty;
  };

  const rows: ScanMessageRow[] = [];
  const pageMids: number[] = [];
  for (const raw of rawMessages) {
    if (!isObj(raw)) continue;
    const mid = Number(raw.mid);
    if (!Number.isFinite(mid)) continue;
    pageMids.push(mid);
    cache.set(`${arg.cachePrefix}:${mid}`, raw);
    for (const key of cache.keys()) {
      if (cache.size <= 4000) break;
      cache.delete(key);
    }

    const media = isObj(raw.media) ? raw.media : null;
    const documentMedia = media && isObj(media.document) ? media.document : null;
    const attachments: ScanAttachmentRow[] = [];
    if (documentMedia) {
      const documentId = documentMedia.id;
      const attributes = Array.isArray(documentMedia.attributes) ? documentMedia.attributes : [];
      let fileName = '';
      const mimeType =
        typeof documentMedia.mime_type === 'string' ? documentMedia.mime_type : null;
      const sizeBytes =
        typeof documentMedia.size === 'number' && Number.isFinite(documentMedia.size)
          ? documentMedia.size
          : null;
      for (const attribute of attributes) {
        if (!isObj(attribute)) continue;
        if (
          attribute._ === 'documentAttributeFilename' &&
          typeof attribute.file_name === 'string'
        ) {
          fileName = attribute.file_name;
        }
      }
      if (!fileName) {
        const extension =
          mimeType === 'video/mp4'
            ? '.mp4'
            : mimeType === 'video/x-matroska'
              ? '.mkv'
              : mimeType === 'video/webm'
                ? '.webm'
                : '';
        fileName = `telegram-${String(documentId ?? mid)}${extension}`;
      }
      attachments.push({
        attachmentKey: String(documentId ?? mid),
        fileName,
        sizeBytes,
        mimeType,
        ...mediaMetaOfDocument(documentMedia),
      });
    }

    rows.push({
      mid,
      id: typeof raw.id === 'number' ? raw.id : null,
      text: typeof raw.message === 'string' ? raw.message : '',
      date: typeof raw.date === 'number' ? raw.date : null,
      attachments,
    });
  }

  if (rows.length === 0) {
    if (reportedCount > 0) {
      // Never turn "the page says there are matches" into "search succeeded with
      // 0 results": that is the silent-fake-success class of bug this adapter
      // fails closed on.
      return fail(
        'web_changed',
        `搜索返回 ${reportedCount} 条命中，但页面没有给出可解析的消息对象（result.messages 为空或全部不可识别）；` +
          '拒绝把 0 条当成搜索成功（Web 构建可能变更或 searchType 不再返回 messages）',
      );
    }
    if (!countKnown) {
      // No matches reported and no usable count: the result shape is unreadable,
      // so a "successful empty page" cannot be proven.
      return fail(
        'web_changed',
        '搜索结果既没有 count 也没有可解析的 messages；无法确认这是空结果还是页面结构变更',
      );
    }
    return {
      ok: true,
      rows: [],
      count: 0,
      // 0 matches means there is nothing left to page through.
      isEndTop: true,
      firstMid: null,
      lastMid: null,
      source: 'messages',
      historyCount: 0,
      missingCount: 0,
    };
  }

  const isEnd = result.isEnd;
  const isEndTop = typeof isEnd === 'boolean' ? isEnd : isObj(isEnd) && Boolean(isEnd.top);
  return {
    ok: true,
    rows,
    count: rows.length,
    isEndTop,
    firstMid: pageMids.length > 0 ? pageMids[0]! : rows[0]!.mid,
    lastMid: pageMids.length > 0 ? pageMids[pageMids.length - 1]! : rows[rows.length - 1]!.mid,
    source: 'messages',
    historyCount: 0,
    missingCount: 0,
  };
}

/**
 * 频道 key + 消息 id → Telegram 消息链接 hash（`#@channel/mid`）。
 *
 * **纯函数，不在页面里执行**（Node 侧调用）：只有 Telegram 用户名形态的 key
 * 才能拼出可用的消息链接。数字 peer（`-100…`）、bot token（含 `:`）以及非法
 * mid 一律返回 `null`，调用方据此跳过「按链接强制加载」。
 */
export function messageHashForChannel(channelKey: string, mid: number): string | null {
  if (typeof channelKey !== 'string') return null;
  // Telegram 用户名：字母开头，4–32 位，只允许字母/数字/下划线。
  if (!/^[A-Za-z][A-Za-z0-9_]{3,}$/.test(channelKey)) return null;
  if (!Number.isFinite(mid) || mid <= 0) return null;
  return `#@${channelKey}/${mid}`;
}

/** Start the Service-Worker backed download and open the response stream. */
export async function startDownloadInPage(arg: StartDownloadArg): Promise<StartDownloadResult> {
  const isObj = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null;
  const asText = (value: unknown): string => (typeof value === 'string' ? value : '');
  const fail = (code: PageFailureCode, reason: string): PageFailure => ({ ok: false, code, reason });

  const w = window as unknown as {
    appImManager?: { managers?: Record<string, unknown> };
    appDownloadManager?: Record<string, unknown>;
    __dramaAdapterMessages?: Map<string, unknown>;
    __dramaAdapterStream?: Record<string, unknown>;
  };
  const managers = w.appImManager?.managers;
  if (!isObj(managers)) {
    return fail('no_capability', '页面管理器 appImManager.managers 尚未就绪，无法下载附件');
  }
  const messagesManager = isObj(managers.appMessagesManager)
    ? managers.appMessagesManager
    : undefined;
  const peerId = Number(arg.peerId);
  if (!Number.isFinite(peerId)) return fail('no_capability', `无效的频道 peerId：${arg.peerId}`);

  const cache = w.__dramaAdapterMessages;
  const cached = cache ? cache.get(`${arg.cachePrefix}:${arg.mid}`) : null;
  let message: unknown = cached;
  const getMessageByPeer =
    messagesManager && typeof messagesManager.getMessageByPeer === 'function'
      ? (messagesManager.getMessageByPeer as unknown as (
          peerIdValue: number,
          mid: number,
        ) => unknown)
      : undefined;
  if (!isObj(message) && getMessageByPeer) {
    try {
      // Worker-proxied manager: this returns a thenable in current builds.
      message = await getMessageByPeer.call(messagesManager, peerId, arg.mid);
    } catch {
      message = null;
    }
  }

  // Old messages (e.g. a seg2/seg3 continuation of a multi-part upload) sit
  // outside the currently loaded history window: neither the scan cache nor
  // `getMessageByPeer` can see them, so a retry of an old task must force-load
  // a history page around the target mid before declaring it unavailable.
  if (!isObj(message)) {
    const store =
      w.__dramaAdapterMessages ?? (w.__dramaAdapterMessages = new Map<string, unknown>());
    const remember = (raw: unknown): void => {
      if (!isObj(raw)) return;
      const mid = Number(raw.mid);
      if (!Number.isFinite(mid)) return;
      store.set(`${arg.cachePrefix}:${mid}`, raw);
      for (const key of store.keys()) {
        if (store.size <= 4000) break;
        store.delete(key);
      }
    };

    const getHistory =
      messagesManager && typeof messagesManager.getHistory === 'function'
        ? (messagesManager.getHistory as unknown as (
            options: Record<string, unknown>,
          ) => unknown)
        : undefined;
    const attempts: string[] = [];
    let floodSeen = false;
    let floodSeconds = 0;
    let missingCount = 0;
    let thrownCount = 0;

    if (!getHistory) {
      attempts.push('页面管理器缺少 getHistory');
    } else {
      // `offsetId = mid + 1` puts the target at the top of the returned page;
      // the second attempt (`offsetId = mid`) covers builds that page downwards
      // inclusively. Both are needed because paging direction is not part of the
      // documented contract and differs across Web K builds.
      for (const offsetId of [arg.mid + 1, arg.mid]) {
        let result: unknown;
        try {
          result = await getHistory.call(messagesManager, { peerId, limit: 100, offsetId });
        } catch (error) {
          attempts.push(`offsetId=${offsetId} 调用失败（${String((error as Error)?.message ?? error)}）`);
          continue;
        }
        if (!isObj(result)) {
          attempts.push(`offsetId=${offsetId} 返回无法识别的结果`);
          continue;
        }
        if (isObj(result.flood)) {
          const flood = result.flood;
          floodSeen = true;
          floodSeconds =
            Number(flood.seconds) ||
            Number(flood.wait) ||
            Number(flood.remaining) ||
            Number(flood.next_rate) ||
            0;
          break;
        }

        const legacyMessages = Array.isArray(result.messages)
          ? (result.messages as unknown[])
          : [];
        for (const raw of legacyMessages) remember(raw);

        const historyEntries = Array.isArray(result.history)
          ? (result.history as unknown[])
          : [];
        const mids: number[] = [];
        for (const entry of historyEntries) {
          // Some builds store `"<peerId>_<mid>"` strings instead of numeric mids.
          const raw = String(entry);
          const tail = raw.includes('_') ? (raw.split('_').pop() ?? '') : raw;
          const mid = Number(tail);
          if (Number.isFinite(mid)) mids.push(mid);
        }
        if (mids.length > 0) {
          if (!getMessageByPeer) {
            missingCount += mids.length;
          } else {
            const concurrency = 8;
            for (let start = 0; start < mids.length; start += concurrency) {
              const slice = mids.slice(start, start + concurrency);
              const settled = await Promise.all(
                slice.map(async (mid) => {
                  try {
                    // Worker-proxied manager: this returns a thenable.
                    const raw = await getMessageByPeer.call(messagesManager, peerId, mid);
                    return { raw: isObj(raw) ? raw : null, error: false };
                  } catch {
                    return { raw: null, error: true };
                  }
                }),
              );
              for (const item of settled) {
                if (item.raw) remember(item.raw);
                else {
                  missingCount += 1;
                  if (item.error) thrownCount += 1;
                }
              }
            }
          }
        }
        attempts.push(
          `offsetId=${offsetId} 返回 ${legacyMessages.length} 条消息/${mids.length} 个 mid`,
        );

        const found = store.get(`${arg.cachePrefix}:${arg.mid}`);
        if (isObj(found)) {
          message = found;
          break;
        }
      }
    }

    if (!isObj(message)) {
      if (floodSeen) {
        return {
          ...fail('flood_wait', 'Telegram 限制搜索频率，请稍后重试'),
          floodWaitSeconds: floodSeconds || 60,
        };
      }
      const tried = attempts.length > 0 ? attempts.join('；') : '未执行';
      // `message_not_loaded` = 「目标消息不在已加载的页面窗口里」。适配器可以按
      // 消息链接（`#@channel/mid`）强制加载后重试；`attachment_unavailable`
      // 只留给「消息读到了但没有可下载文档」这类真正的终态。
      return fail(
        'message_not_loaded',
        `来源消息 mid=${arg.mid} 不可读：页面缓存与 getMessageByPeer 均未返回该消息，` +
          `历史窗口加载（${tried}）也未找到目标 mid` +
          (missingCount > 0
            ? `，其中 ${missingCount} 个 mid 无法解析${thrownCount > 0 ? `（${thrownCount} 次异常）` : ''}`
            : '') +
          '；消息可能已删除、超出可加载历史或页面已重新加载',
      );
    }
  }
  const media = isObj(message.media) ? message.media : null;
  const documentMedia = media && isObj(media.document) ? media.document : null;
  if (!documentMedia) {
    return fail(
      'attachment_unavailable',
      '来源消息没有可下载的文档/视频附件（图片等其它媒体暂未映射）',
    );
  }

  const manager = w.appDownloadManager ?? managers.appDownloadManager;
  if (!isObj(manager) || typeof manager.downloadToDisc !== 'function') {
    return fail(
      'unsupported',
      '页面下载管理器 appDownloadManager.downloadToDisc 缺失：无法建立 Service Worker 下载流（Web 构建可能变更）',
    );
  }

  const mimeType = typeof documentMedia.mime_type === 'string' ? documentMedia.mime_type : null;
  const sizeBytes =
    typeof documentMedia.size === 'number' && Number.isFinite(documentMedia.size)
      ? documentMedia.size
      : null;
  const attributes = Array.isArray(documentMedia.attributes) ? documentMedia.attributes : [];
  let fileName = arg.preferredFileName || '';
  if (!fileName) {
    for (const attribute of attributes) {
      if (isObj(attribute) && attribute._ === 'documentAttributeFilename') {
        fileName = asText(attribute.file_name);
        if (fileName) break;
      }
    }
  }
  if (!fileName) fileName = `telegram-${String(documentMedia.id ?? arg.mid)}`;

  const previous = w.__dramaAdapterStream;
  if (previous) {
    try {
      const previousReader = previous.reader as
        | { cancel?: () => Promise<void> }
        | null
        | undefined;
      if (previousReader && typeof previousReader.cancel === 'function') {
        await previousReader.cancel();
      }
    } catch {
      /* ignore previous stream cleanup */
    }
    delete w.__dramaAdapterStream;
  }

  const options: Record<string, unknown> = { media: documentMedia, fileName };
  try {
    const downloadToDisc = manager.downloadToDisc as unknown as (
      optionsValue: Record<string, unknown>,
      stream: boolean,
    ) => unknown;
    const download = downloadToDisc.call(manager, options, true);
    const downloadId = options.downloadId;
    if (!downloadId) {
      return fail(
        'unsupported',
        '浏览器服务工作线程下载通道不可用：downloadToDisc 未返回 downloadId（请确认 Chromium 允许 Service Worker）',
      );
    }
    const state: Record<string, unknown> = {
      options,
      download,
      reader: null,
      error: null,
      cancelled: false,
    };
    const downloadPromise = download as Promise<unknown> | undefined;
    if (downloadPromise && typeof downloadPromise.catch === 'function') {
      downloadPromise.catch((error: unknown) => {
        state.error = String((error as Error)?.message ?? error);
      });
    }
    w.__dramaAdapterStream = state;
    const response = await fetch(`d/${String(downloadId)}`);
    if (!response.ok) return fail('network', `下载流 HTTP ${response.status}`);
    if (!response.body) {
      return fail('unsupported', '下载流响应没有 body（Service Worker 未就绪）');
    }
    state.reader = response.body.getReader();
    return {
      ok: true,
      downloadId: String(downloadId),
      attachmentKey: String(documentMedia.id ?? arg.mid),
      fileName,
      totalBytes: sizeBytes,
      mimeType,
    };
  } catch (error) {
    return fail('network', `启动浏览器下载失败：${String((error as Error)?.message ?? error)}`);
  }
}

export interface ForceLoadMessageArg {
  peerId: number;
  mid: number;
  hash: string;
  cachePrefix: string;
  timeoutMs: number;
}

/**
 * 强制把目标消息加载进页面（等价于用户手动点开
 * `https://web.telegram.org/k/#@<频道>/<mid>`）。
 *
 * 只在 `startDownloadInPage` 已经返回 `message_not_loaded` 之后调用：排队久了
 * 或页面重启后，目标 mid 不在已加载的历史窗口里，`getMessageByPeer` 只会对
 * 已加载消息返回对象，回退 `getHistory` 也只拿得到 mid。改 hash 会触发 Web K
 * 打开对应会话并把锚点消息拉进窗口。
 *
 * 判定顺序：先看缓存/manager（`via:'cache'`），否则跳链接并每 250ms 轮询
 * 缓存、`getMessageByPeer` 与 `[data-mid]` DOM 节点，直到 `timeoutMs`。
 * 本函数**不得抛异常**：所有页面 manager 访问都包 try/catch，超时返回
 * `{ok:false}` 由适配器回退到原有失败映射。
 */
export async function forceLoadMessageByLinkInPage(arg: ForceLoadMessageArg): Promise<{
  ok: boolean;
  via: 'cache' | 'hash' | null;
  reason: string | null;
}> {
  const isObj = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null;
  const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
  const isThenable = (value: unknown): value is Promise<unknown> =>
    isObj(value) && typeof (value as { then?: unknown }).then === 'function';

  const w = window as unknown as {
    appImManager?: { managers?: Record<string, unknown> };
    __dramaAdapterMessages?: Map<string, unknown>;
  };
  const cacheKey = `${String(arg.cachePrefix)}:${String(arg.mid)}`;

  /** Worker 代理的 manager 可能返回 thenable；只把 settle 成对象的当「已加载」。 */
  const settle = async (value: unknown, waitMs: number): Promise<unknown> => {
    if (!isThenable(value)) return value;
    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      return await Promise.race([
        value,
        new Promise<null>((resolve) => {
          timer = setTimeout(() => resolve(null), waitMs);
        }),
      ]);
    } catch {
      return null;
    } finally {
      if (timer !== null) clearTimeout(timer);
    }
  };

  const readable = async (): Promise<boolean> => {
    try {
      const cache = w.__dramaAdapterMessages;
      const cached = cache ? cache.get(cacheKey) : undefined;
      if (isObj(cached) && !isThenable(cached)) return true;
    } catch {
      /* 页面缓存读不到时继续走 manager 与 DOM 判据 */
    }
    try {
      const managers = w.appImManager ? w.appImManager.managers : undefined;
      const messagesManager =
        isObj(managers) && isObj(managers.appMessagesManager)
          ? managers.appMessagesManager
          : undefined;
      const getMessageByPeer =
        messagesManager && typeof messagesManager.getMessageByPeer === 'function'
          ? (messagesManager.getMessageByPeer as unknown as (
              peerIdValue: number,
              midValue: number,
            ) => unknown)
          : undefined;
      if (getMessageByPeer) {
        const found = await settle(
          getMessageByPeer.call(messagesManager, arg.peerId, arg.mid),
          400,
        );
        if (isObj(found)) return true;
      }
    } catch {
      /* manager 抛错 = 尚未加载 */
    }
    try {
      return document.querySelector(`[data-mid="${String(arg.mid)}"]`) !== null;
    } catch {
      return false;
    }
  };

  if (await readable()) return { ok: true, via: 'cache', reason: null };

  try {
    // 相同 hash 再赋值不会触发路由：跳过即可，后面靠轮询兜底。
    if (window.location.hash !== arg.hash) window.location.hash = arg.hash;
  } catch {
    /* 受限页面忽略链接跳转失败 */
  }

  const timeoutMs = Number.isFinite(arg.timeoutMs) && arg.timeoutMs > 0 ? arg.timeoutMs : 0;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await sleep(250);
    if (await readable()) return { ok: true, via: 'hash', reason: null };
  }
  return {
    ok: false,
    via: null,
    reason: `按消息链接加载后仍不在页面缓存（timeout ${timeoutMs}ms）`,
  };
}

/** Read up to ~1 MiB of the active download stream; caller writes it to disk. */
export async function readDownloadBatchInPage(
  arg: { idleTimeoutMs?: number } = {},
): Promise<DownloadBatchResult> {
  // task-14: default 60s (was 15s); the server passes its env-configured value.
  const requested = Number(arg?.idleTimeoutMs);
  const idleTimeoutMs = Number.isFinite(requested) && requested > 0
    ? Math.min(300_000, Math.max(15_000, Math.trunc(requested)))
    : 60_000;
  const fail = (code: PageFailureCode, reason: string): PageFailure => ({ ok: false, code, reason });
  const w = window as unknown as {
    __dramaAdapterStream?: {
      reader?: { read: () => Promise<{ done: boolean; value?: Uint8Array }> } | null;
      error?: string | null;
      cancelled?: boolean;
    };
  };
  const state = w.__dramaAdapterStream;
  if (!state || !state.reader) {
    return fail('no_capability', '浏览器下载会话不存在（可能已被取消或页面已刷新）');
  }

  const chunks: Uint8Array[] = [];
  let size = 0;
  let done = false;
  const start = Date.now();
  while (size < 1048576 && Date.now() - start < 2000) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const part = await Promise.race([
        state.reader.read(),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(
            () => reject(new Error(`下载流连续 ${Math.round(idleTimeoutMs / 1000)} 秒无响应`)),
            idleTimeoutMs,
          );
        }),
      ]);
      if (part.done) {
        done = true;
        break;
      }
      if (part.value && part.value.length > 0) {
        chunks.push(part.value);
        size += part.value.length;
      }
    } catch (error) {
      return fail('network', `读取浏览器下载流失败：${String((error as Error)?.message ?? error)}`);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  if (state.cancelled) return fail('cancelled', '下载已取消');
  if (state.error) return fail('network', `浏览器下载流错误：${state.error}`);

  let binary = '';
  for (const chunk of chunks) {
    for (let offset = 0; offset < chunk.length; offset += 32768) {
      binary += String.fromCharCode(...chunk.subarray(offset, offset + 32768));
    }
  }
  return { ok: true, done, base64: btoa(binary), size };
}

/** Cancel and drop the active page-side download stream. */
export async function stopDownloadInPage(): Promise<{ ok: true }> {
  const w = window as unknown as {
    __dramaAdapterStream?: {
      reader?: { cancel?: () => Promise<void> } | null;
      download?: { cancel?: () => void } | null;
      cancelled?: boolean;
    };
  };
  const state = w.__dramaAdapterStream;
  if (state) {
    state.cancelled = true;
    try {
      if (state.reader && typeof state.reader.cancel === 'function') await state.reader.cancel();
    } catch {
      /* ignore */
    }
    try {
      if (state.download && typeof state.download.cancel === 'function') state.download.cancel();
    } catch {
      /* ignore */
    }
    delete w.__dramaAdapterStream;
  }
  return { ok: true };
}

/** Type the two-step-verification password into the official password card. */
export function submitPasswordInPage(password: string): PasswordSubmitResult {
  const fail = (code: PageFailureCode, reason: string): PageFailure => ({ ok: false, code, reason });
  const candidates = [
    'input[type="password"]',
    '.card-password input',
    'input[name="password"]',
    '#password',
  ];
  let input: HTMLInputElement | null = null;
  for (const selector of candidates) {
    const element = document.querySelector(selector) as HTMLInputElement | null;
    if (element) {
      input = element;
      break;
    }
  }
  if (!input) {
    return fail(
      'no_capability',
      '页面上未找到两步验证密码输入框（当前可能不在密码步骤，或 Web 构建已变更）',
    );
  }

  try {
    const descriptor = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');
    if (descriptor && typeof descriptor.set === 'function') {
      descriptor.set.call(input, password);
    } else {
      input.value = password;
    }
  } catch {
    input.value = password;
  }
  input.focus();
  input.dispatchEvent(new Event('input', { bubbles: true }));
  input.dispatchEvent(new Event('change', { bubbles: true }));

  const form = input.closest('form');
  if (form) {
    if (typeof form.requestSubmit === 'function') {
      form.requestSubmit();
    } else {
      form.submit();
    }
    return { ok: true, method: 'form-submit' };
  }

  const button = document.querySelector(
    '.card-password button[type="submit"], .card-password .btn-primary, .page-sign button.btn-primary, button.btn-primary',
  ) as HTMLButtonElement | null;
  if (button) {
    button.click();
    return { ok: true, method: 'button-click' };
  }

  input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true }));
  input.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', code: 'Enter', bubbles: true }));
  return { ok: true, method: 'enter-key' };
}

/** Read a visible password error, if the page currently shows one. */
export function readAuthErrorInPage(): AuthErrorProbe {
  const errorNodes = Array.from(
    document.querySelectorAll(
      '.card-password .error, .input-field-error, .error-text, .auth-error, .popup-error',
    ),
  );
  for (const node of errorNodes) {
    const text = (node.textContent || '').trim();
    if (text) return { text };
  }
  const bodyText = document.body ? (document.body.innerText || '').slice(0, 6000) : '';
  const patterns = [
    /incorrect password[^\n]*/i,
    /wrong password[^\n]*/i,
    /invalid password[^\n]*/i,
    /密码[^\n]*(?:错误|不正确)[^\n]*/,
  ];
  for (const pattern of patterns) {
    const match = bodyText.match(pattern);
    if (match) return { text: match[0].trim() };
  }
  return { text: null };
}

/* ------------------------------------------------------------------ bot peer
 *
 * Bot/user peers (feat-12-05-bot-query, design §1.2). Everything below follows
 * the same constraint as the rest of this file: the function body is serialised
 * into the page, so it may not reference module scope and duplicates small
 * mapping helpers on purpose. Hard facts from the 2026-12-05 probe
 * (`artifacts/feasibility/youxiu-bot/20261205T031401Z/report.md`):
 *   - opening a chat: `location.hash` is NOT reliable (verify probe
 *     `artifacts/e2e/bot-query/20261205T044616Z/probe/open3`: 18s with
 *     `hasInput:false`, `lastOpenedPeerId:"0"`, `title:null`). Preferred order is
 *     `appImManager.setPeer(peerId)`, then a DOM click on
 *     `#column-left [data-peer-id=…]`, and hash only as the last resort;
 *   - the first use requires the START button inside the input plate (the
 *     contenteditable is replaced by that button until it was clicked);
 *   - sending must come from the adapter as trusted keyboard events
 *     (`page.keyboard.insertText` + `press('Enter')`): a synthetic
 *     `KeyboardEvent` (`isTrusted=false`) has no evidence of working in Web K,
 *     and the internal `appMessagesManager.sendText` produces no message;
 *   - own messages are flagged in `pFlags.out`, not `message.out`;
 *   - `getHistory` only returns `history: [mid]` and every message object must
 *     be resolved through `getMessageByPeer(peerId, mid)` with a POSITIVE peerId.
 */

export interface PeerResolveArg {
  username: string | null;
  numericId: number | null;
}

export interface ResolvedPeer {
  kind: string;
  /** Positive for users/bots, negative for channels/supergroups. */
  peerId: string;
  title: string;
  username: string | null;
}

export type ResolvePeerResult = { ok: true; peer: ResolvedPeer } | PageFailure;

/**
 * 「打开会话 + 聚焦输入框」的入参。发送本身不在这里做：Web K 的
 * tiptap/ProseMirror 对 `isTrusted=false` 的合成 KeyboardEvent 没有实证，
 * 适配器改用 Playwright 的可信键盘事件（`page.keyboard.insertText` +
 * `press('Enter')`）。
 */
export interface PeerChatArg {
  peerId: string;
  /** Header title of the peer, used to refuse focusing the wrong chat. */
  expectedTitle?: string | null;
  /** Total budget for opening the chat. */
  openTimeoutMs?: number;
}

/** Which route actually opened the chat (diagnostics, adapter event log). */
export type PeerOpenRoute = 'already_open' | 'set_peer' | 'dom_click' | 'hash';

/**
 * 只回报「会话是否打开」，**不做聚焦判据**：tiptap 在会话打开瞬间会重挂编辑器，
 * 页面内 `el.focus()` 的结果随后会失效（verify 探针 `20261205T052500Z`：
 * `sameNode:false`、`activeElement=BODY`）。聚焦由适配器在会话稳定后用
 * `page.locator(...).focus()` + `activeElement` 复验完成。
 */
export type PeerChatPageResult =
  | { ok: true; via: PeerOpenRoute; title: string | null; lastOpenedPeerId: string | null }
  | PageFailure;

/** 轮询己方消息回显（`pFlags.out`）的入参。 */
export interface PeerEchoArg {
  peerId: string;
  text: string;
  /** Highest mid already loaded before sending; the echo must be above it. */
  baselineMid?: number | null;
  timeoutMs?: number;
}

export type PeerEchoPageResult = { ok: true; mid: number | null } | PageFailure;

export interface PeerReadArg {
  peerId: string;
  limit: number;
  offsetId: number;
}

export interface PeerEntityRow {
  kind: string;
  offset: number;
  length: number;
  url: string | null;
}

export interface PeerButtonRow {
  text: string;
  type: string;
  url: string | null;
  data: string | null;
}

export interface PeerMediaRow {
  documentId: string;
  fileName: string;
  mimeType: string | null;
  sizeBytes: number | null;
  /** 实测媒体元数据；圆视频/动图/纯文件/图片各按自己的规则给值，判不出来是 null。 */
  width?: number | null;
  height?: number | null;
  durationSeconds?: number | null;
  videoCodec?: string | null;
}

export interface PeerMessageRow {
  mid: number;
  date: number;
  out: boolean;
  text: string;
  entities: PeerEntityRow[];
  buttons: PeerButtonRow[];
  media: PeerMediaRow | null;
}

export type PeerReadResult = { ok: true; messages: PeerMessageRow[] } | PageFailure;

/**
 * 轮询机器人回复（`/start <token>` 之后的一条新 incoming 消息）。
 *
 * `baselineText` 覆盖「原地编辑同一条消息」的构建：mid 不变但文本变化时也算新回复。
 */
export interface PeerReplyArg {
  peerId: string;
  baselineMid?: number | null;
  baselineText?: string | null;
  timeoutMs?: number;
}

export type PeerReplyPageResult = { ok: true; message: PeerMessageRow | null } | PageFailure;

/**
 * Resolve any peer (bot/user/channel) and return its peerId with the sign the
 * page expects: positive for users and bots, negative for channels.
 *
 * Deliberately a sibling of `resolveChannelInPage` instead of a call into it:
 * Playwright serialises one function body, so "reuse" would be an undefined
 * identifier in the page. The channel-only rejection lives in the adapter
 * (`resolveChannel`), not here — this probe is the bot-capable variant.
 */
export async function resolvePeerInPage(arg: PeerResolveArg): Promise<ResolvePeerResult> {
  const isObj = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null;
  const asText = (value: unknown): string => (typeof value === 'string' ? value : '');
  const fail = (code: PageFailureCode, reason: string): PageFailure => ({ ok: false, code, reason });
  const signedPeerId = (kind: string, rawId: unknown): string | null => {
    const numeric =
      typeof rawId === 'number' ? rawId : Number.parseInt(String(rawId ?? ''), 10);
    if (!Number.isFinite(numeric) || numeric === 0) return null;
    const absolute = Math.abs(Math.trunc(numeric));
    const positive = kind === 'user' || kind === 'bot';
    return String(positive ? absolute : -absolute);
  };
  const describe = (peer: Record<string, unknown>, fallback: string): ResolvedPeer => {
    const kind = asText(peer._) || 'unknown';
    const username = asText(peer.username) || null;
    const title =
      asText(peer.title) ||
      [asText(peer.first_name), asText(peer.last_name)].filter(Boolean).join(' ') ||
      username ||
      fallback;
    return { kind, peerId: signedPeerId(kind, peer.id) ?? '0', title, username };
  };

  const w = window as unknown as {
    appImManager?: { managers?: Record<string, unknown> };
  };
  const managers = w.appImManager?.managers;
  if (!isObj(managers)) {
    return fail(
      'no_capability',
      '页面管理器 appImManager.managers 尚未就绪（浏览器未登录或 Telegram Web 未加载完成）',
    );
  }
  const usersManager = isObj(managers.appUsersManager) ? managers.appUsersManager : undefined;
  const chatsManager = isObj(managers.appChatsManager) ? managers.appChatsManager : undefined;
  const peersManager = isObj(managers.appPeersManager) ? managers.appPeersManager : undefined;

  if (arg.numericId !== null && arg.numericId !== undefined) {
    const numeric = Number(arg.numericId);
    if (!Number.isFinite(numeric) || numeric === 0) {
      return fail('not_found', `无法识别的数字标识：${String(arg.numericId)}`);
    }
    // Users/bots and channels use opposite peerId signs, and the input side does
    // not say which one a bare number is: probe both before giving up.
    const attempts = numeric > 0 ? [numeric, -numeric] : [numeric, Math.abs(numeric)];
    const getChat =
      chatsManager && typeof chatsManager.getChat === 'function'
        ? (chatsManager.getChat as unknown as (id: string) => unknown)
        : undefined;
    const getPeer =
      peersManager && typeof peersManager.getPeer === 'function'
        ? (peersManager.getPeer as unknown as (peerIdValue: number) => unknown)
        : undefined;
    try {
      for (const candidate of attempts) {
        let peer: unknown;
        if (getPeer) peer = await getPeer.call(peersManager, candidate);
        if (!isObj(peer) && getChat) peer = await getChat.call(chatsManager, String(candidate));
        if (!isObj(peer)) continue;
        const described = describe(peer, String(numeric));
        if (described.peerId === '0') continue;
        return { ok: true, peer: described };
      }
    } catch (error) {
      return fail('resolve_error', `读取数字标识失败：${String((error as Error)?.message ?? error)}`);
    }
    return fail('not_found', `页面会话中找不到 id=${numeric} 的会话`);
  }

  const username = asText(arg.username).replace(/^@/, '');
  if (!username) return fail('not_found', '会话用户名为空');
  if (!usersManager || typeof usersManager.resolveUsername !== 'function') {
    return fail('no_capability', '页面管理器缺少 appUsersManager.resolveUsername，无法解析会话');
  }
  try {
    const resolve = usersManager.resolveUsername as unknown as (name: string) => Promise<unknown>;
    const peer = await resolve.call(usersManager, username);
    if (!isObj(peer)) return fail('not_found', `未找到 @${username} 对应的会话`);
    const described = describe(peer, username);
    if (described.peerId === '0') {
      return fail('resolve_error', `@${username} 解析结果缺少可用的 peerId`);
    }
    return { ok: true, peer: described };
  } catch (error) {
    return fail('resolve_error', `解析 @${username} 失败：${String((error as Error)?.message ?? error)}`);
  }
}

/**
 * 打开会话（**不聚焦、不发消息**）。
 *
 * 发送由适配器用可信键盘事件完成（`page.keyboard.insertText` + `press('Enter')`）：
 * Web K 的 tiptap/ProseMirror 对 `isTrusted=false` 的合成 KeyboardEvent 没有实证，
 * `.btn-send` 也不一定存在。
 *
 * 聚焦故意不在这里做：会话刚打开时 tiptap 会重挂编辑器，页面内 `el.focus()`
 * 之后 `activeElement` 会回落到 `BODY`（verify 探针 `20261205T052500Z/probe/page-1`
 * 实测 `sameNode:false`；idle 400ms 仍是 BODY）。适配器的做法是「本函数返回 →
 * 等 250ms 让会话稳定 → `locator.focus()` + `activeElement` 复验（3 次重试）」。
 *
 * 打开会话三条路径，按证据排序（verify 探针
 * `artifacts/e2e/bot-query/20261205T044616Z/probe/open3`：本机构建上 hash 路由
 * 18s 拿不到输入框，`lastOpenedPeerId=0`、`title=null`）：
 *   1. `appImManager.setPeer(peerId)` / `setPeer({peerId})`：worker 代理可能返回
 *      thenable，必须 await；两种签名都试，每次给 4s 窗口；
 *   2. 点会话列表项 `#column-left [data-peer-id="<peerId>"]`：DOM click 不受滚动
 *      可见性限制（探针第二轮就是这么点开的）；
 *   3. 最后才 `location.hash`（本构建不可靠，仅兜底）。
 *
 * 判据：`appImManager.lastOpenedPeerId === String(peerId)` 或标题命中；两条都读不到
 * 时接受输入框（否则永远打不开）。三条都失败返回 `web_changed`——这是页面/会话
 * 打开问题，**不是**授权失效，不能映射成 `unauthorized`/`reauth_required`。
 */
export async function preparePeerChatInPage(arg: PeerChatArg): Promise<PeerChatPageResult> {
  const isObj = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null;
  const fail = (code: PageFailureCode, reason: string): PageFailure => ({ ok: false, code, reason });
  const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

  const w = window as unknown as {
    appImManager?: {
      managers?: Record<string, unknown>;
      setPeer?: unknown;
      lastOpenedPeerId?: unknown;
    };
  };
  if (!isObj(w.appImManager) || !isObj(w.appImManager.managers)) {
    return fail('no_capability', '页面管理器 appImManager.managers 尚未就绪，无法打开会话');
  }
  const peerId = Number(arg.peerId);
  if (!Number.isFinite(peerId) || peerId === 0) {
    return fail('no_capability', `无效的 peerId：${arg.peerId}`);
  }
  const peerIdText = String(peerId);

  const findInput = (): HTMLElement | null => {
    for (const selector of [
      '.input-message-input[contenteditable="true"]',
      '.input-message-input',
      '#editable-message-text',
    ]) {
      const node = document.querySelector(selector) as HTMLElement | null;
      if (node) return node;
    }
    return null;
  };
  const chatTitle = (): string => {
    for (const selector of [
      '.chat .top .peer-title',
      '#column-center .peer-title',
      '.chat-info .peer-title',
      '.top .peer-title',
    ]) {
      const node = document.querySelector(selector);
      const value = node && node.textContent ? node.textContent.trim() : '';
      if (value) return value;
    }
    return '';
  };
  const normalize = (value: string): string => value.replace(/\s+/g, ' ').trim().toLowerCase();
  const wantedTitle = typeof arg.expectedTitle === 'string' ? normalize(arg.expectedTitle) : '';

  /** `lastOpenedPeerId` 可能是 number/string/peer 对象；`0`/空视为「没有会话」。 */
  const openedPeerId = (): string | null => {
    const raw = w.appImManager ? w.appImManager.lastOpenedPeerId : undefined;
    if (raw === null || raw === undefined) return null;
    if (typeof raw === 'number' || typeof raw === 'string') {
      const text = String(raw);
      return text === '' || text === '0' ? null : text;
    }
    if (isObj(raw)) {
      for (const key of ['peerId', 'peer_id', 'id', 'user_id', 'chat_id']) {
        const value = raw[key];
        if (typeof value === 'number' || typeof value === 'string') {
          const text = String(value);
          if (text !== '' && text !== '0') return text;
        }
      }
    }
    return null;
  };

  const openState = (): HTMLElement | null => {
    const input = findInput();
    if (!input) return null;
    if (openedPeerId() === peerIdText) return input;
    const title = normalize(chatTitle());
    if (title !== '') {
      return !wantedTitle || title.includes(wantedTitle) || wantedTitle.includes(title)
        ? input
        : null;
    }
    // 两个判据都读不到：接受输入框（best effort），否则永远打不开。
    return openedPeerId() === null ? input : null;
  };

  /** START 挡道时只点一次；会话不对就绝不点（否则会订阅错的 bot）。 */
  const gateButton = (): HTMLElement | null => {
    const button = document.querySelector(
      '#column-center .chat-input button.btn-primary, .chat-input-plate button.btn-primary',
    ) as HTMLElement | null;
    if (!button) return null;
    const opened = openedPeerId();
    if (opened !== null && opened !== peerIdText) return null;
    const title = normalize(chatTitle());
    if (wantedTitle && title && !title.includes(wantedTitle) && !wantedTitle.includes(title)) {
      return null;
    }
    return button;
  };

  let startClicked = false;
  const waitForOpen = async (deadline: number): Promise<HTMLElement | null> => {
    while (Date.now() < deadline) {
      const input = openState();
      if (input) return input;
      if (!startClicked) {
        const button = gateButton();
        if (button) {
          // `c-ripple` 会吞掉真实指针点击，DOM click 有效（探针 §2.5）。
          try {
            button.click();
          } catch {
            /* keep polling */
          }
          startClicked = true;
        }
      }
      await sleep(200);
    }
    return openState();
  };

  const findDialogRow = (): HTMLElement | null => {
    for (const selector of [
      `#column-left [data-peer-id="${peerIdText}"]`,
      `#column-left .chatlist-chat[data-peer-id="${peerIdText}"]`,
      `.chatlist-chat[data-peer-id="${peerIdText}"]`,
      `[data-peer-id="${peerIdText}"]`,
    ]) {
      const node = document.querySelector(selector) as HTMLElement | null;
      if (node) return node;
    }
    return null;
  };

  const attempts: string[] = [];
  const openDeadline = Date.now() + Math.max(1000, Number(arg.openTimeoutMs) || 15000);
  let via: PeerOpenRoute | null = null;
  let input = openState();
  if (input) via = 'already_open';

  // 1) 内部 API（首选）：先数字，再对象签名。
  const setPeer =
    w.appImManager && typeof w.appImManager.setPeer === 'function'
      ? (w.appImManager.setPeer as unknown as (value: unknown) => unknown)
      : undefined;
  if (!input && setPeer) {
    const forms: Array<{ label: string; value: unknown }> = [
      { label: 'setPeer(peerId)', value: peerId },
      { label: 'setPeer({peerId})', value: { peerId } },
    ];
    for (const form of forms) {
      try {
        // worker 代理：返回 thenable，必须 await。
        await setPeer.call(w.appImManager, form.value);
      } catch (thrown) {
        attempts.push(`${form.label} 调用失败（${String((thrown as Error)?.message ?? thrown)}）`);
        continue;
      }
      input = await waitForOpen(Math.min(openDeadline, Date.now() + 4000));
      attempts.push(input ? `${form.label} 打开成功` : `${form.label} 已调用但会话未打开`);
      if (input) {
        via = 'set_peer';
        break;
      }
    }
  } else if (!input) {
    attempts.push('页面没有可用的 appImManager.setPeer');
  }

  // 2) 次选：点会话列表项。
  if (!input) {
    const row = findDialogRow();
    if (row) {
      try {
        row.scrollIntoView({ block: 'center' });
      } catch {
        /* scroll is best effort */
      }
      try {
        row.click();
      } catch {
        /* keep polling */
      }
      input = await waitForOpen(Math.min(openDeadline, Date.now() + 5000));
      attempts.push(input ? '点击会话列表打开成功' : '点击会话列表后会话未打开');
      if (input) via = 'dom_click';
    } else {
      attempts.push('会话列表里找不到该 peer 的行');
    }
  }

  // 3) 最后：hash 路由（本构建实测不稳定）。
  if (!input) {
    if (location.hash !== `#${peerIdText}`) location.hash = peerIdText;
    input = await waitForOpen(openDeadline);
    attempts.push(input ? 'hash 路由打开成功' : 'hash 路由未打开会话');
    if (input) via = 'hash';
  }

  if (!input) {
    return fail(
      'web_changed',
      `无法打开会话 ${peerIdText}：${attempts.join('；')}。` +
        '（已依次尝试内部 API、会话列表点击与 hash；本构建的 hash 路由不可靠，' +
        '属于页面结构/会话打开问题，不是授权失效）',
    );
  }

  return {
    ok: true,
    via: via ?? 'already_open',
    title: chatTitle() || null,
    lastOpenedPeerId: openedPeerId(),
  };
}

/** Read the newest messages of a peer (bot/user), mapped for the service layer. */
export async function readPeerMessagesInPage(arg: PeerReadArg): Promise<PeerReadResult> {
  const isObj = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null;
  const fail = (code: PageFailureCode, reason: string): PageFailure => ({ ok: false, code, reason });

  const w = window as unknown as {
    appImManager?: { managers?: Record<string, unknown> };
  };
  const managers = w.appImManager?.managers;
  if (!isObj(managers)) {
    return fail('no_capability', '页面管理器 appImManager.managers 尚未就绪，无法读取会话消息');
  }
  const messagesManager = isObj(managers.appMessagesManager)
    ? managers.appMessagesManager
    : undefined;
  if (!messagesManager || typeof messagesManager.getHistory !== 'function') {
    return fail('no_capability', '页面管理器缺少 appMessagesManager.getHistory，无法读取会话消息');
  }
  const peerId = Number(arg.peerId);
  if (!Number.isFinite(peerId) || peerId === 0) {
    return fail('no_capability', `无效的 peerId：${arg.peerId}`);
  }
  const limit = Math.min(Math.max(Math.trunc(Number(arg.limit) || 20), 1), 100);
  const offsetId = Number.isFinite(Number(arg.offsetId)) ? Math.trunc(Number(arg.offsetId)) : 0;

  /*
   * 实测媒体元数据（分辨率/时长/编码）。必须定义在本函数体内：Playwright 只序列化
   * 这个函数，模块作用域的符号在页面里是 undefined（同 `isObj`/`fail`）。
   *
   * 规则（对应 `document.attributes` 的一手事实）：
   *  - `documentAttributeVideo` 且不是圆视频 → w/h/duration/video_codec；
   *  - `documentAttributeImageSize`（图片）→ 只有 w/h；
   *  - `documentAttributeAnimated`（动图/无声 webm）或圆视频 → 四字段全 null：它们不是
   *    剧集画质的依据，但附件本身照常返回（不许因此丢消息）；
   *  - 纯文件名文档（.mkv/.ts 这类）→ 四字段全 null，不报错。
   * 数值只接受有限正数并取整：Telegram 对未知尺寸会填 0，0 必须输出 null。
   */
  const mediaMetaOfDocument = (
    doc: Record<string, unknown>,
  ): {
    width: number | null;
    height: number | null;
    durationSeconds: number | null;
    videoCodec: string | null;
  } => {
    const positiveInt = (value: unknown): number | null => {
      if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return null;
      const truncated = Math.trunc(value);
      return truncated > 0 ? truncated : null;
    };
    const empty = {
      width: null as number | null,
      height: null as number | null,
      durationSeconds: null as number | null,
      videoCodec: null as string | null,
    };
    const attributes = Array.isArray(doc.attributes) ? doc.attributes : [];
    let video: Record<string, unknown> | null = null;
    let imageSize: Record<string, unknown> | null = null;
    let animated = false;
    let round = false;
    for (const attribute of attributes) {
      if (!isObj(attribute)) continue;
      if (attribute._ === 'documentAttributeVideo') {
        if (video === null) video = attribute;
        if (attribute.round_message === true) round = true;
      } else if (attribute._ === 'documentAttributeImageSize') {
        if (imageSize === null) imageSize = attribute;
      } else if (attribute._ === 'documentAttributeAnimated') {
        animated = true;
      }
    }
    // `appDocsManager.saveDoc()` 把这些属性提升成了 `document.type`。
    if (doc.type === 'round') round = true;
    if (doc.type === 'gif') animated = true;
    if (round || animated) return empty;
    if (video !== null) {
      const codec = video.video_codec;
      return {
        width: positiveInt(video.w),
        height: positiveInt(video.h),
        durationSeconds: positiveInt(video.duration),
        videoCodec: typeof codec === 'string' && codec.trim() !== '' ? codec.trim() : null,
      };
    }
    if (imageSize !== null) {
      return {
        width: positiveInt(imageSize.w),
        height: positiveInt(imageSize.h),
        durationSeconds: null,
        videoCodec: null,
      };
    }
    return empty;
  };

  const mapMessage = (raw: Record<string, unknown>): PeerMessageRow | null => {
    const mid = Number(raw.mid);
    if (!Number.isFinite(mid)) return null;
    const entities: PeerEntityRow[] = [];
    if (Array.isArray(raw.entities)) {
      for (const entity of raw.entities) {
        if (!isObj(entity)) continue;
        const offset = Number(entity.offset);
        const length = Number(entity.length);
        if (!Number.isFinite(offset) || !Number.isFinite(length)) continue;
        entities.push({
          kind: typeof entity._ === 'string' ? entity._ : 'unknown',
          offset: Math.trunc(offset),
          length: Math.trunc(length),
          url: typeof entity.url === 'string' ? entity.url : null,
        });
      }
    }
    const buttons: PeerButtonRow[] = [];
    const markup = isObj(raw.replyInlineMarkup)
      ? raw.replyInlineMarkup
      : isObj(raw.replyMarkup)
        ? raw.replyMarkup
        : null;
    if (markup && Array.isArray(markup.rows)) {
      for (const row of markup.rows) {
        if (!isObj(row)) continue;
        const list = Array.isArray(row.buttons) ? row.buttons : [];
        for (const button of list) {
          if (!isObj(button)) continue;
          const label =
            typeof button.text === 'string'
              ? button.text
              : typeof button.buttonText === 'string'
                ? button.buttonText
                : '';
          let data: string | null = null;
          const rawData = button.data;
          if (typeof rawData === 'string') {
            data = rawData;
          } else if (rawData instanceof Uint8Array) {
            let binary = '';
            for (let index = 0; index < rawData.length && index < 64; index += 1) {
              binary += String.fromCharCode(rawData[index] as number);
            }
            data = binary;
          } else if (isObj(rawData) && typeof rawData.bytes === 'string') {
            data = rawData.bytes;
          }
          buttons.push({
            text: label.trim(),
            type: typeof button._ === 'string' ? button._ : 'unknown',
            url: typeof button.url === 'string' ? button.url : null,
            data,
          });
        }
      }
    }
    let media: PeerMediaRow | null = null;
    const mediaObject = isObj(raw.media) ? raw.media : null;
    const document = mediaObject && isObj(mediaObject.document) ? mediaObject.document : null;
    if (document) {
      const attributes = Array.isArray(document.attributes) ? document.attributes : [];
      let fileName = '';
      for (const attribute of attributes) {
        if (
          isObj(attribute) &&
          attribute._ === 'documentAttributeFilename' &&
          typeof attribute.file_name === 'string'
        ) {
          fileName = attribute.file_name;
        }
      }
      const documentId = String(document.id ?? mid);
      if (!fileName) fileName = `telegram-${documentId}`;
      media = {
        documentId,
        fileName,
        mimeType: typeof document.mime_type === 'string' ? document.mime_type : null,
        sizeBytes:
          typeof document.size === 'number' && Number.isFinite(document.size)
            ? document.size
            : null,
        ...mediaMetaOfDocument(document),
      };
    }
    return {
      mid,
      date: typeof raw.date === 'number' ? raw.date : 0,
      out: (isObj(raw.pFlags) && raw.pFlags.out === true) || raw.out === true,
      text: typeof raw.message === 'string' ? raw.message : '',
      entities,
      buttons,
      media,
    };
  };

  let result: unknown;
  try {
    const getHistory = messagesManager.getHistory as unknown as (
      options: Record<string, unknown>,
    ) => Promise<unknown>;
    result = await getHistory.call(messagesManager, { peerId, limit, offsetId });
  } catch (error) {
    return fail('unknown', `读取会话历史失败：${String((error as Error)?.message ?? error)}`);
  }
  if (!isObj(result)) return fail('unknown', '读取会话历史返回了无法识别的结果');
  if (isObj(result.flood)) {
    const flood = result.flood;
    const seconds =
      Number(flood.seconds) ||
      Number(flood.wait) ||
      Number(flood.remaining) ||
      Number(flood.next_rate) ||
      0;
    return {
      ...fail('flood_wait', 'Telegram 限制读取频率，请稍后重试'),
      floodWaitSeconds: seconds || 60,
    };
  }

  const legacy = Array.isArray(result.messages) ? result.messages : [];
  const rawMessages: Record<string, unknown>[] = [];
  for (const raw of legacy) if (isObj(raw)) rawMessages.push(raw);

  let historyCount = 0;
  let missingCount = 0;
  if (rawMessages.length === 0 && Array.isArray(result.history) && result.history.length > 0) {
    const mids: number[] = [];
    for (const entry of result.history) {
      const rawEntry = String(entry);
      const tail = rawEntry.includes('_') ? (rawEntry.split('_').pop() ?? '') : rawEntry;
      const mid = Number(tail);
      if (Number.isFinite(mid)) mids.push(mid);
    }
    historyCount = mids.length;
    const getMessageByPeer =
      typeof messagesManager.getMessageByPeer === 'function'
        ? (messagesManager.getMessageByPeer as unknown as (
            peerIdValue: number,
            mid: number,
          ) => unknown)
        : undefined;
    if (!getMessageByPeer) {
      return fail(
        'no_capability',
        '当前 Web 构建的历史分页只返回消息 mid，但页面管理器缺少 getMessageByPeer，无法组装消息',
      );
    }
    for (const mid of mids) {
      try {
        const message = await getMessageByPeer.call(messagesManager, peerId, mid);
        if (isObj(message)) rawMessages.push(message);
        else missingCount += 1;
      } catch {
        missingCount += 1;
      }
    }
    if (rawMessages.length === 0) {
      return fail(
        'web_changed',
        `读取会话历史返回 ${historyCount} 个 mid，但逐条 getMessageByPeer 一条都取不到（页面可能已重载或 Web 内部对象已变更）`,
      );
    }
  }

  const messages: PeerMessageRow[] = [];
  for (const raw of rawMessages) {
    const mapped = mapMessage(raw);
    if (mapped) messages.push(mapped);
  }
  messages.sort((left, right) => right.mid - left.mid);
  return { ok: true, messages };
}

/**
 * 轮询 `getHistory` 找这次发送的己方回显（`pFlags.out`），返回它的 mid。
 *
 * 键盘事件由适配器发出（见 `preparePeerChatInPage`），这里只读，不合成任何事件。
 * `baselineMid` 是发送前的最高 mid：没有它会把上一次查询的己方消息当成这次的回显。
 */
export async function awaitPeerOwnMessageInPage(arg: PeerEchoArg): Promise<PeerEchoPageResult> {
  const isObj = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null;
  const fail = (code: PageFailureCode, reason: string): PageFailure => ({ ok: false, code, reason });
  const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

  const w = window as unknown as {
    appImManager?: { managers?: Record<string, unknown> };
  };
  const managers = w.appImManager?.managers;
  if (!isObj(managers)) {
    return fail('no_capability', '页面管理器 appImManager.managers 尚未就绪，无法读取会话');
  }
  const messagesManager = isObj(managers.appMessagesManager)
    ? managers.appMessagesManager
    : undefined;
  if (!messagesManager || typeof messagesManager.getHistory !== 'function') {
    return fail('no_capability', '页面管理器缺少 appMessagesManager.getHistory，无法读取会话');
  }
  const peerId = Number(arg.peerId);
  if (!Number.isFinite(peerId) || peerId === 0) {
    return fail('no_capability', `无效的 peerId：${arg.peerId}`);
  }
  const text = typeof arg.text === 'string' ? arg.text : '';
  // 这里**保留** `unsupported`，不改成 invalid_request：
  //  1. 这是页面探针的词汇表（`PageFailureCode`），它描述「这个探针拒绝这种请求形状」；
  //  2. 适配器契约层已经在触达页面前用 `invalid_request` 拒过空内容
  //     （`playwright.sendPeerText`），本分支在线上不可达，只是注入函数里的防御；
  //  3. 为它新增一个 `PageFailureCode` 只会让页面词汇表多一个没有生产者的同义词。
  if (text.trim() === '') return fail('unsupported', '发送内容为空');
  const baselineMid = typeof arg.baselineMid === 'number' ? arg.baselineMid : null;
  const timeoutMs = Math.max(300, Number(arg.timeoutMs) || 6000);
  const sentAt = Math.floor(Date.now() / 1000) - 2;
  const probe = text.length > 16 ? text.slice(0, 16) : text;

  const getMessageByPeer =
    typeof messagesManager.getMessageByPeer === 'function'
      ? (messagesManager.getMessageByPeer as unknown as (
          peerIdValue: number,
          mid: number,
        ) => unknown)
      : undefined;
  const getHistory = messagesManager.getHistory as unknown as (
    options: Record<string, unknown>,
  ) => unknown;
  const readRecent = async (limit: number): Promise<Record<string, unknown>[]> => {
    const result = await getHistory.call(messagesManager, { peerId, limit, offsetId: 0 });
    if (!isObj(result)) return [];
    const collected: Record<string, unknown>[] = [];
    for (const raw of Array.isArray(result.messages) ? result.messages : []) {
      if (isObj(raw)) collected.push(raw);
    }
    if (collected.length === 0 && Array.isArray(result.history) && getMessageByPeer) {
      for (const entry of result.history) {
        const rawEntry = String(entry);
        const tail = rawEntry.includes('_') ? (rawEntry.split('_').pop() ?? '') : rawEntry;
        const mid = Number(tail);
        if (!Number.isFinite(mid)) continue;
        try {
          const message = await getMessageByPeer.call(messagesManager, peerId, mid);
          if (isObj(message)) collected.push(message);
        } catch {
          /* a single unresolved mid must not abort the poll */
        }
      }
    }
    return collected;
  };

  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    let recent: Record<string, unknown>[];
    try {
      recent = await readRecent(10);
    } catch {
      recent = [];
    }
    for (const raw of recent) {
      const mid = Number(raw.mid);
      if (!Number.isFinite(mid)) continue;
      if (baselineMid !== null ? mid <= baselineMid : Number(raw.date) < sentAt) continue;
      const out = (isObj(raw.pFlags) && raw.pFlags.out === true) || raw.out === true;
      if (!out) continue;
      const body = typeof raw.message === 'string' ? raw.message : '';
      if (body !== text && !body.includes(probe)) continue;
      return { ok: true, mid };
    }
    await sleep(250);
  }
  return { ok: true, mid: null };
}

/**
 * 轮询机器人对 `/start <token>` 的回复：发送前最高 mid 之上的第一条 incoming。
 *
 * 证据（report R1）：一条 `/start` 对应一条回复（mid 2474，`messageMediaDocument`）；
 * 门槛消息同样是「一条新消息」。翻页是原地编辑，所以另外认「baseline mid 的文本变了」。
 * 返回的消息可能没有 media（门槛/异常文案），由服务层决定 409 的具体码。
 */
export async function awaitPeerNewMessageInPage(arg: PeerReplyArg): Promise<PeerReplyPageResult> {
  const isObj = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null;
  const fail = (code: PageFailureCode, reason: string): PageFailure => ({ ok: false, code, reason });
  const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

  const w = window as unknown as {
    appImManager?: { managers?: Record<string, unknown> };
  };
  const managers = w.appImManager?.managers;
  if (!isObj(managers)) {
    return fail('no_capability', '页面管理器 appImManager.managers 尚未就绪，无法读取会话');
  }
  const messagesManager = isObj(managers.appMessagesManager)
    ? managers.appMessagesManager
    : undefined;
  if (!messagesManager || typeof messagesManager.getHistory !== 'function') {
    return fail('no_capability', '页面管理器缺少 appMessagesManager.getHistory，无法读取会话');
  }
  const peerId = Number(arg.peerId);
  if (!Number.isFinite(peerId) || peerId === 0) {
    return fail('no_capability', `无效的 peerId：${arg.peerId}`);
  }
  const baselineMid = typeof arg.baselineMid === 'number' ? arg.baselineMid : null;
  const baselineText = typeof arg.baselineText === 'string' ? arg.baselineText : null;
  const timeoutMs = Math.max(500, Number(arg.timeoutMs) || 20000);

  /*
   * 实测媒体元数据（分辨率/时长/编码）。必须定义在本函数体内：Playwright 只序列化
   * 这个函数，模块作用域的符号在页面里是 undefined（同 `isObj`/`fail`）。
   *
   * 规则（对应 `document.attributes` 的一手事实）：
   *  - `documentAttributeVideo` 且不是圆视频 → w/h/duration/video_codec；
   *  - `documentAttributeImageSize`（图片）→ 只有 w/h；
   *  - `documentAttributeAnimated`（动图/无声 webm）或圆视频 → 四字段全 null：它们不是
   *    剧集画质的依据，但附件本身照常返回（不许因此丢消息）；
   *  - 纯文件名文档（.mkv/.ts 这类）→ 四字段全 null，不报错。
   * 数值只接受有限正数并取整：Telegram 对未知尺寸会填 0，0 必须输出 null。
   */
  const mediaMetaOfDocument = (
    doc: Record<string, unknown>,
  ): {
    width: number | null;
    height: number | null;
    durationSeconds: number | null;
    videoCodec: string | null;
  } => {
    const positiveInt = (value: unknown): number | null => {
      if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return null;
      const truncated = Math.trunc(value);
      return truncated > 0 ? truncated : null;
    };
    const empty = {
      width: null as number | null,
      height: null as number | null,
      durationSeconds: null as number | null,
      videoCodec: null as string | null,
    };
    const attributes = Array.isArray(doc.attributes) ? doc.attributes : [];
    let video: Record<string, unknown> | null = null;
    let imageSize: Record<string, unknown> | null = null;
    let animated = false;
    let round = false;
    for (const attribute of attributes) {
      if (!isObj(attribute)) continue;
      if (attribute._ === 'documentAttributeVideo') {
        if (video === null) video = attribute;
        if (attribute.round_message === true) round = true;
      } else if (attribute._ === 'documentAttributeImageSize') {
        if (imageSize === null) imageSize = attribute;
      } else if (attribute._ === 'documentAttributeAnimated') {
        animated = true;
      }
    }
    // `appDocsManager.saveDoc()` 把这些属性提升成了 `document.type`。
    if (doc.type === 'round') round = true;
    if (doc.type === 'gif') animated = true;
    if (round || animated) return empty;
    if (video !== null) {
      const codec = video.video_codec;
      return {
        width: positiveInt(video.w),
        height: positiveInt(video.h),
        durationSeconds: positiveInt(video.duration),
        videoCodec: typeof codec === 'string' && codec.trim() !== '' ? codec.trim() : null,
      };
    }
    if (imageSize !== null) {
      return {
        width: positiveInt(imageSize.w),
        height: positiveInt(imageSize.h),
        durationSeconds: null,
        videoCodec: null,
      };
    }
    return empty;
  };

  const mapMessage = (raw: Record<string, unknown>): PeerMessageRow | null => {
    const mid = Number(raw.mid);
    if (!Number.isFinite(mid)) return null;
    const entities: PeerEntityRow[] = [];
    if (Array.isArray(raw.entities)) {
      for (const entity of raw.entities) {
        if (!isObj(entity)) continue;
        const offset = Number(entity.offset);
        const length = Number(entity.length);
        if (!Number.isFinite(offset) || !Number.isFinite(length)) continue;
        entities.push({
          kind: typeof entity._ === 'string' ? entity._ : 'unknown',
          offset: Math.trunc(offset),
          length: Math.trunc(length),
          url: typeof entity.url === 'string' ? entity.url : null,
        });
      }
    }
    const buttons: PeerButtonRow[] = [];
    const markup = isObj(raw.replyInlineMarkup)
      ? raw.replyInlineMarkup
      : isObj(raw.replyMarkup)
        ? raw.replyMarkup
        : null;
    if (markup && Array.isArray(markup.rows)) {
      for (const row of markup.rows) {
        if (!isObj(row)) continue;
        const list = Array.isArray(row.buttons) ? row.buttons : [];
        for (const button of list) {
          if (!isObj(button)) continue;
          const label =
            typeof button.text === 'string'
              ? button.text
              : typeof button.buttonText === 'string'
                ? button.buttonText
                : '';
          let data: string | null = null;
          const rawData = button.data;
          if (typeof rawData === 'string') {
            data = rawData;
          } else if (rawData instanceof Uint8Array) {
            let binary = '';
            for (let index = 0; index < rawData.length && index < 64; index += 1) {
              binary += String.fromCharCode(rawData[index] as number);
            }
            data = binary;
          } else if (isObj(rawData) && typeof rawData.bytes === 'string') {
            data = rawData.bytes;
          }
          buttons.push({
            text: label.trim(),
            type: typeof button._ === 'string' ? button._ : 'unknown',
            url: typeof button.url === 'string' ? button.url : null,
            data,
          });
        }
      }
    }
    let media: PeerMediaRow | null = null;
    const mediaObject = isObj(raw.media) ? raw.media : null;
    const document = mediaObject && isObj(mediaObject.document) ? mediaObject.document : null;
    if (document) {
      const attributes = Array.isArray(document.attributes) ? document.attributes : [];
      let fileName = '';
      for (const attribute of attributes) {
        if (
          isObj(attribute) &&
          attribute._ === 'documentAttributeFilename' &&
          typeof attribute.file_name === 'string'
        ) {
          fileName = attribute.file_name;
        }
      }
      const documentId = String(document.id ?? mid);
      if (!fileName) fileName = `telegram-${documentId}`;
      media = {
        documentId,
        fileName,
        mimeType: typeof document.mime_type === 'string' ? document.mime_type : null,
        sizeBytes:
          typeof document.size === 'number' && Number.isFinite(document.size) ? document.size : null,
        ...mediaMetaOfDocument(document),
      };
    }
    return {
      mid,
      date: typeof raw.date === 'number' ? raw.date : 0,
      out: (isObj(raw.pFlags) && raw.pFlags.out === true) || raw.out === true,
      text: typeof raw.message === 'string' ? raw.message : '',
      entities,
      buttons,
      media,
    };
  };

  const getMessageByPeer =
    typeof messagesManager.getMessageByPeer === 'function'
      ? (messagesManager.getMessageByPeer as unknown as (
          peerIdValue: number,
          mid: number,
        ) => unknown)
      : undefined;
  const getHistory = messagesManager.getHistory as unknown as (
    options: Record<string, unknown>,
  ) => unknown;
  const readRecent = async (limit: number): Promise<Record<string, unknown>[]> => {
    const result = await getHistory.call(messagesManager, { peerId, limit, offsetId: 0 });
    if (!isObj(result)) return [];
    const collected: Record<string, unknown>[] = [];
    for (const raw of Array.isArray(result.messages) ? result.messages : []) {
      if (isObj(raw)) collected.push(raw);
    }
    if (collected.length === 0 && Array.isArray(result.history) && getMessageByPeer) {
      for (const entry of result.history) {
        const rawEntry = String(entry);
        const tail = rawEntry.includes('_') ? (rawEntry.split('_').pop() ?? '') : rawEntry;
        const mid = Number(tail);
        if (!Number.isFinite(mid)) continue;
        try {
          const message = await getMessageByPeer.call(messagesManager, peerId, mid);
          if (isObj(message)) collected.push(message);
        } catch {
          /* ignore a single unresolved mid */
        }
      }
    }
    return collected;
  };

  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    let recent: Record<string, unknown>[];
    try {
      recent = await readRecent(10);
    } catch {
      recent = [];
    }
    const fresh: PeerMessageRow[] = [];
    for (const raw of recent) {
      const mapped = mapMessage(raw);
      if (!mapped || mapped.out) continue;
      if (baselineMid !== null && mapped.mid <= baselineMid) continue;
      fresh.push(mapped);
    }
    if (fresh.length > 0) {
      fresh.sort((left, right) => left.mid - right.mid);
      return { ok: true, message: fresh[0]! };
    }
    if (baselineMid !== null && baselineText !== null) {
      for (const raw of recent) {
        const mapped = mapMessage(raw);
        if (!mapped || mapped.out) continue;
        if (mapped.mid !== baselineMid) continue;
        if (mapped.text.trim() === '' || mapped.text === baselineText) continue;
        return { ok: true, message: mapped };
      }
    }
    await sleep(500);
  }
  return { ok: true, message: null };
}
