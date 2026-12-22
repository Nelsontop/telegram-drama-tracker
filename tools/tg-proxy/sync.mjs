#!/usr/bin/env node
/**
 * sync.mjs — self-healing Telegram proxy for the NAS: subscription -> candidates
 * -> real probes -> fastest node written to xray.json -> restart xray.
 *
 * Usage:
 *   node tools/tg-proxy/sync.mjs            # daily sync: always pick a fresh node
 *   node tools/tg-proxy/sync.mjs --once     # same as above (explicit)
 *   node tools/tg-proxy/sync.mjs --check    # health gate: exit 0 when 20970 works,
 *                                           # otherwise run a full sync
 *
 * Contracts
 *   - config: ~/.config/tg-proxy/config.json (mode 600, holds the subscription token)
 *   - state : ~/.local/state/tg-proxy/state.json (never contains uuid/password/links)
 *   - log   : ~/.local/state/tg-proxy/sync.log (rotates at 2 MB, links redacted)
 *   - sticky: when a whole round finds zero usable node, xray.json is NOT overwritten
 *             and the previously working config keeps serving.
 *
 * Node built-ins only (no third-party dependencies). The probe speaks SOCKS5 +
 * HTTP/TLS directly on a socket, so `curl` is not required either.
 */
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import tls from 'node:tls';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import { spawn, spawnSync } from 'node:child_process';

const HOME = os.homedir();
const CONFIG_PATH = path.join(HOME, '.config', 'tg-proxy', 'config.json');
const STATE_DIR = path.join(HOME, '.local', 'state', 'tg-proxy');
const STATE_PATH = path.join(STATE_DIR, 'state.json');
const XRAY_CONFIG_PATH = path.join(STATE_DIR, 'xray.json');
const LOG_PATH = path.join(STATE_DIR, 'sync.log');
const PROBE_DIR = path.join(STATE_DIR, 'probe');
const LOG_MAX_BYTES = 2 * 1024 * 1024;
const LOG_KEEP_BYTES = 256 * 1024;
const SUBSCRIPTION_TIMEOUT_MS = 20000;
const PROBE_PORT_BASE = 21000;
const MAX_CANDIDATES = 64;
const APP_SERVICE = 'drama-tracker.service';
const PROXY_SERVICE = 'tg-proxy.service';

const DEFAULTS = {
  subscriptionUrl: '',
  // 拉订阅优先走的本地 SOCKS 端口（v2rayA 的 socks 入口）；直连只做兜底
  subscriptionSocksPort: 20170,
  // 拉订阅时依次探测的本地 SOCKS 端口；第一个可用即采用，全部失败才回退直连
  subscriptionSocksPorts: [],
  socksPort: 20970,
  httpPort: 20971,
  probeUrl: 'https://api.telegram.org',
  probeTimeoutMs: 8000,
  xrayBin: path.join(HOME, '.local/bin/xray'),
  // Extra interfaces the socks/http inbounds bind to. Containers reach the host
  // through a docker bridge gateway, so deployments add that address here.
  listenHosts: ['127.0.0.1'],
  // LAN devices (phones/laptops) may use the proxy too — always behind basic
  // auth, because an xray socks/http inbound without accounts is an open proxy.
  lanListen: { hosts: [], username: '', password: '' },
  // v2rayA 透明代理的标记位（`fwmark 0x40/0xc0`）；打上后本机出站不会被它劫持。
  outboundMark: 64,
  // v2rayA 面板是节点选择的单一事实来源：优先照它的当前出站建链路，
  // 读不到/不可用时再退回订阅扫描。
  preferV2raya: true,
  v2raya: { container: 'v2raya', configPath: '/etc/v2raya/config.json' },
};

/** Neither links nor uuid/password may reach the log; track them for scrub(). */
const secrets = new Set();

// ---------------------------------------------------------------------------
// logging
// ---------------------------------------------------------------------------

function ensureDirs() {
  fs.mkdirSync(path.dirname(CONFIG_PATH), { recursive: true, mode: 0o700 });
  fs.mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 });
  fs.mkdirSync(PROBE_DIR, { recursive: true, mode: 0o700 });
}

function rotateLogIfNeeded() {
  try {
    const st = fs.statSync(LOG_PATH);
    if (st.size < LOG_MAX_BYTES) return;
    const tail = fs.readFileSync(LOG_PATH).subarray(-LOG_KEEP_BYTES).toString('utf8');
    const cut = tail.indexOf('\n');
    const kept = cut === -1 ? '' : tail.slice(cut + 1);
    fs.writeFileSync(LOG_PATH, kept, { mode: 0o600 });
  } catch {
    /* no log yet, nothing to rotate */
  }
}

function scrub(text) {
  let out = String(text ?? '');
  for (const s of secrets) {
    if (s && s.length >= 4) out = out.split(s).join('***');
  }
  // Every share link collapses to `scheme ***@host:port`; the `://` delimiter is dropped on
  // purpose so no substring of a share link survives (`grep 'vless://' sync.log` stays empty).
  return out
    .replace(/(vless|trojan|hysteria2|anytls|vmess|ssr|ss):\/\/[^\s"'\\]+/gi, (match) => {
      const scheme = match.slice(0, match.indexOf('://'));
      const rest = match.slice(match.indexOf('://') + 3);
      const at = rest.lastIndexOf('@');
      if (at === -1) return `${scheme} ***`;
      const hostPort = rest.slice(at + 1).split(/[/?#]/)[0];
      return `${scheme} ***@${hostPort}`;
    })
    .replace(/([?&](?:pbk|sid|password|uuid|id)=)[^&\s"']+/gi, '$1***');
}

function log(level, message) {
  const line = `${new Date().toISOString()} [${level}] ${scrub(message)}\n`;
  try {
    rotateLogIfNeeded();
    fs.appendFileSync(LOG_PATH, line, { mode: 0o600 });
  } catch {
    /* logging must never break the sync */
  }
  process.stderr.write(line);
}

const info = (m) => log('info', m);
const warn = (m) => log('warn', m);
const error = (m) => log('error', m);

// ---------------------------------------------------------------------------
// config / state helpers
// ---------------------------------------------------------------------------

function loadConfig() {
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
  } catch (e) {
    throw new Error(`config unreadable (${CONFIG_PATH}): ${e.code ?? e.message}`);
  }
  const cfg = { ...DEFAULTS, ...raw };
  cfg.socksPort = Number(cfg.socksPort);
  cfg.httpPort = Number(cfg.httpPort);
  cfg.probeTimeoutMs = Number(cfg.probeTimeoutMs) || DEFAULTS.probeTimeoutMs;
  const subSocks = Number(cfg.subscriptionSocksPort);
  cfg.subscriptionSocksPort = Number.isInteger(subSocks) && subSocks > 0 && subSocks < 65536 ? subSocks : DEFAULTS.subscriptionSocksPort;
  const extraPorts = Array.isArray(cfg.subscriptionSocksPorts) ? cfg.subscriptionSocksPorts : [];
  const normalizedPorts = extraPorts.map(Number).filter((n) => Number.isInteger(n) && n > 0 && n < 65536);
  cfg.subscriptionSocksPorts = [...new Set([...normalizedPorts, cfg.subscriptionSocksPort, cfg.socksPort])].filter(
    (n) => Number.isInteger(n) && n > 0 && n < 65536,
  );
  cfg.xrayBin = cfg.xrayBin || DEFAULTS.xrayBin;
  const hosts = Array.isArray(cfg.listenHosts) ? cfg.listenHosts : DEFAULTS.listenHosts;
  cfg.listenHosts = [...new Set(hosts.filter((h) => typeof h === 'string' && h.trim()).map((h) => h.trim()))];
  if (!cfg.listenHosts.includes('127.0.0.1')) cfg.listenHosts.unshift('127.0.0.1');
  if (cfg.subscriptionUrl) secrets.add(cfg.subscriptionUrl);
  const lan = cfg.lanListen && typeof cfg.lanListen === 'object' ? cfg.lanListen : DEFAULTS.lanListen;
  const lanHosts = Array.isArray(lan.hosts)
    ? [...new Set(lan.hosts.filter((h) => typeof h === 'string' && h.trim()).map((h) => h.trim()))]
    : [];
  const lanUsername = typeof lan.username === 'string' ? lan.username.trim() : '';
  const lanPassword = typeof lan.password === 'string' ? lan.password : '';
  cfg.lanListen = lanHosts.length > 0 && lanUsername && lanPassword
    ? { hosts: lanHosts, username: lanUsername, password: lanPassword }
    : { hosts: [], username: '', password: '' };
  if (cfg.lanListen.hosts.length === 0 && lanHosts.length > 0) {
    warn('lanListen ignored: username/password missing (refusing to expose an unauthenticated proxy)');
  }
  if (cfg.lanListen.password) secrets.add(cfg.lanListen.password);
  const mark = Number(cfg.outboundMark);
  cfg.outboundMark = Number.isInteger(mark) && mark > 0 && mark <= 0xffffff ? mark : DEFAULTS.outboundMark;
  cfg.preferV2raya = cfg.preferV2raya !== false;
  const va = cfg.v2raya && typeof cfg.v2raya === 'object' ? cfg.v2raya : {};
  cfg.v2raya = {
    container: typeof va.container === 'string' && va.container.trim() ? va.container.trim() : DEFAULTS.v2raya.container,
    configPath: typeof va.configPath === 'string' && va.configPath.trim() ? va.configPath.trim() : DEFAULTS.v2raya.configPath,
  };
  return cfg;
}

function readState() {
  try {
    return JSON.parse(fs.readFileSync(STATE_PATH, 'utf8'));
  } catch {
    return null;
  }
}

function writeState(patch) {
  const state = { ...(readState() ?? {}), ...patch, updatedAt: new Date().toISOString() };
  writeFileAtomic(STATE_PATH, `${JSON.stringify(state, null, 2)}\n`);
  return state;
}

function writeFileAtomic(file, content, mode = 0o600) {
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, content, { mode });
  fs.renameSync(tmp, file);
  try {
    fs.chmodSync(file, mode);
  } catch {
    /* best effort */
  }
}

function nodeLabel(node) {
  return node ? `${node.protocol} ***@${node.host}:${node.port}` : '(none)';
}

// ---------------------------------------------------------------------------
// subscription -> candidate nodes
// ---------------------------------------------------------------------------

function decodeBase64Body(body) {
  const cleaned = body.replace(/\s+/g, '').replace(/-/g, '+').replace(/_/g, '/');
  const pad = cleaned.length % 4 === 0 ? '' : '='.repeat(4 - (cleaned.length % 4));
  return Buffer.from(cleaned + pad, 'base64').toString('utf8');
}

function extractLinks(body) {
  const trimmed = body.trim();
  const text = /^[a-z0-9]+:\/\//i.test(trimmed) ? trimmed : decodeBase64Body(trimmed);
  return text
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter((s) => /^[a-z0-9]+:\/\//i.test(s));
}

function fetchSubscriptionViaSocks(cfg, redirects = 0) {
  return new Promise((resolve, reject) => {
    if (!cfg.subscriptionUrl) return reject(new Error('config.subscriptionUrl is empty'));
    let url;
    try {
      url = new URL(cfg.subscriptionUrl);
    } catch {
      return reject(new Error('config.subscriptionUrl is not a valid URL'));
    }
    const useTls = url.protocol === 'https:';
    const destPort = Number(url.port || (useTls ? 443 : 80));
    const reqPath = `${url.pathname || '/'}${url.search || ''}`;
    socksConnect(cfg.subscriptionSocksPort, url.hostname, destPort, SUBSCRIPTION_TIMEOUT_MS)
      .then((sock) => {
        let stream = sock;
        let settled = false;
        let timer = null;
        const finish = (err, value) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          try {
            stream.destroy();
          } catch {
            /* ignore */
          }
          if (err) reject(err);
          else resolve(value);
        };
        const sendRequest = () => {
          stream.write(
            `GET ${reqPath} HTTP/1.1\r\nHost: ${url.host}\r\nUser-Agent: v2rayN/6.42\r\nAccept: */*\r\nConnection: close\r\n\r\n`,
          );
        };
        timer = setTimeout(() => finish(new Error('subscription timeout')), SUBSCRIPTION_TIMEOUT_MS);
        if (useTls) {
          stream = tls.connect({ socket: sock, host: url.hostname, ...(net.isIP(url.hostname) ? {} : { servername: url.hostname }), ALPNProtocols: ['http/1.1'] });
          stream.on('secureConnect', sendRequest);
          stream.on('error', (e) => finish(new Error(`subscription tls: ${e.code ?? e.message}`)));
        } else {
          stream.on('error', (e) => finish(new Error(`subscription http: ${e.code ?? e.message}`)));
          sendRequest();
        }
        const chunks = [];
        stream.on('data', (c) => chunks.push(Buffer.from(c)));
        stream.on('end', () => {
          const buf = Buffer.concat(chunks);
          const sep = buf.indexOf('\r\n\r\n');
          if (sep < 0) return finish(new Error('subscription bad response'));
          const lines = buf.subarray(0, sep).toString('latin1').split('\r\n');
          const m = /^HTTP\/1\.[01] (\d{3})/.exec(lines[0] || '');
          if (!m) return finish(new Error('subscription bad status'));
          const status = Number(m[1]);
          const headers = {};
          for (const line of lines.slice(1)) {
            const i = line.indexOf(':');
            if (i > 0) headers[line.slice(0, i).trim().toLowerCase()] = line.slice(i + 1).trim();
          }
          if (status >= 300 && status < 400 && headers.location && redirects < 5) {
            let next;
            try {
              next = new URL(headers.location, url).href;
            } catch {
              return finish(new Error('subscription bad redirect'));
            }
            secrets.add(next);
            try {
              stream.destroy();
            } catch {
              /* ignore */
            }
            settled = true;
            clearTimeout(timer);
            return resolve(fetchSubscriptionViaSocks({ ...cfg, subscriptionUrl: next }, redirects + 1));
          }
          if (status !== 200) return finish(new Error(`subscription http ${status}`));
          finish(null, buf.subarray(sep + 4).toString('utf8'));
        });
      })
      .catch((e) => reject(e));
  });
}

function fetchSubscriptionDirect(cfg, redirects = 0) {
  return new Promise((resolve, reject) => {
    if (!cfg.subscriptionUrl) return reject(new Error('config.subscriptionUrl is empty'));
    let url;
    try {
      url = new URL(cfg.subscriptionUrl);
    } catch {
      return reject(new Error('config.subscriptionUrl is not a valid URL'));
    }
    const mod = url.protocol === 'https:' ? https : http;
    const req = mod.get(
      url,
      { headers: { 'User-Agent': 'v2rayN/6.42', Accept: '*/*' }, timeout: SUBSCRIPTION_TIMEOUT_MS },
      (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && redirects < 5) {
          res.resume();
          const next = new URL(res.headers.location, url).href;
          secrets.add(next);
          return resolve(fetchSubscriptionDirect({ ...cfg, subscriptionUrl: next }, redirects + 1));
        }
        if (res.statusCode !== 200) {
          res.resume();
          return reject(new Error(`subscription http ${res.statusCode}`));
        }
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
        res.on('error', (e) => reject(new Error(`subscription body: ${e.code ?? e.message}`)));
      },
    );
    req.on('timeout', () => req.destroy(new Error('subscription timeout')));
    req.on('error', (e) => reject(new Error(`subscription fetch: ${e.code ?? e.message}`)));
  });
}

async function fetchSubscription(cfg, redirects = 0) {
  const ports = Array.isArray(cfg.subscriptionSocksPorts) && cfg.subscriptionSocksPorts.length > 0
    ? cfg.subscriptionSocksPorts
    : [cfg.subscriptionSocksPort];
  const errors = [];
  for (const port of ports) {
    try {
      return await fetchSubscriptionViaSocks({ ...cfg, subscriptionSocksPort: port }, redirects);
    } catch (e) {
      errors.push(`${port}:${scrub(e.message ?? e)}`);
    }
  }
  warn(`subscription socks fetch failed on all candidates (${errors.join(' | ')}); falling back to direct`);
  return fetchSubscriptionDirect(cfg, redirects);
}

function splitHostPort(hostPort) {
  const raw = hostPort.trim();
  if (raw.startsWith('[')) {
    const end = raw.indexOf(']');
    if (end === -1) return null;
    const host = raw.slice(1, end);
    const port = Number(raw.slice(end + 1).replace(/^:/, ''));
    return host && Number.isInteger(port) && port > 0 ? { host, port } : null;
  }
  const i = raw.lastIndexOf(':');
  if (i <= 0) return null;
  const host = raw.slice(0, i);
  const port = Number(raw.slice(i + 1));
  return host && Number.isInteger(port) && port > 0 ? { host, port } : null;
}

/**
 * Parse one share link. Returns { node } for xray-capable nodes,
 * { skipped: protocol } for protocols xray cannot run, null when malformed.
 */
function parseLink(link) {
  const scheme = (link.match(/^([a-z0-9]+):\/\//i)?.[1] ?? '').toLowerCase();
  if (!scheme) return null;
  if (scheme !== 'vless' && scheme !== 'trojan') return { skipped: scheme };

  const head = link.slice(link.indexOf('://') + 3).split('#')[0];
  const qAt = head.indexOf('?');
  const auth = qAt === -1 ? head : head.slice(0, qAt);
  const query = new URLSearchParams(qAt === -1 ? '' : head.slice(qAt + 1));
  const at = auth.lastIndexOf('@');
  if (at <= 0) return null;
  const credential = decodeURIComponent(auth.slice(0, at));
  const hostPort = splitHostPort(auth.slice(at + 1));
  if (!hostPort || !credential) return null;

  const q = (k) => query.get(k) ?? '';
  const net_ = (q('type') || 'tcp').toLowerCase();
  const security = (
    q('security') || (scheme === 'trojan' ? 'tls' : 'none')
  ).toLowerCase();
  if (!['tcp', 'ws', 'grpc'].includes(net_)) return { skipped: `${scheme}/${net_}` };
  if (!['reality', 'tls', 'none'].includes(security)) return { skipped: `${scheme}/${security}` };

  const node = {
    protocol: scheme,
    host: hostPort.host,
    port: hostPort.port,
    net: net_,
    security,
    sni: q('sni') || q('peer') || '',
    fp: q('fp') || '',
    flow: q('flow') || '',
    pbk: q('pbk') || '',
    sid: q('sid') || '',
    path: q('path') || '',
    hostHeader: q('host') || '',
    serviceName: q('serviceName') || '',
  };
  if (scheme === 'vless') {
    node.uuid = credential;
    if (security === 'reality' && (!node.pbk || !node.sni)) return { skipped: 'vless/reality-incomplete' };
  } else {
    node.password = credential;
    if (security !== 'tls') return { skipped: 'trojan/no-tls' };
    if (!node.sni) node.sni = node.hostHeader || node.host;
  }
  secrets.add(credential);
  for (const k of ['pbk', 'sid', 'sni']) if (node[k] && node[k].length >= 8) secrets.add(node[k]);
  return { node };
}

function parseCandidates(links) {
  const nodes = [];
  const skipped = Object.create(null);
  const seen = new Set();
  for (const link of links) {
    const parsed = parseLink(link);
    if (!parsed) {
      skipped.malformed = (skipped.malformed ?? 0) + 1;
      continue;
    }
    if (parsed.skipped) {
      skipped[parsed.skipped] = (skipped[parsed.skipped] ?? 0) + 1;
      continue;
    }
    const { node } = parsed;
    const key = `${node.host}:${node.port}`;
    if (seen.has(key)) {
      skipped.duplicate = (skipped.duplicate ?? 0) + 1;
      continue;
    }
    seen.add(key);
    nodes.push(node);
  }
  return { nodes, skipped };
}

// ---------------------------------------------------------------------------
// xray config generation
// ---------------------------------------------------------------------------

function buildStreamSettings(node, outboundMark) {
  const stream = { network: node.net, security: 'none' };
  // Mark our own egress so a co-hosted transparent proxy (v2rayA uses
  // `ip rule add fwmark 0x40/0xc0 table 100`) routes it back out instead of
  // redirecting it into itself — that would loop our tunnel.
  if (Number.isInteger(outboundMark) && outboundMark > 0) {
    stream.sockopt = { mark: outboundMark };
  }
  if (node.security === 'reality') {
    stream.security = 'reality';
    stream.realitySettings = {
      serverName: node.sni,
      fingerprint: node.fp || 'chrome',
      publicKey: node.pbk,
      shortId: node.sid || '',
      spiderX: '/',
    };
  } else if (node.security === 'tls') {
    stream.security = 'tls';
    stream.tlsSettings = {
      serverName: node.sni || node.host,
      allowInsecure: false,
      ...(node.fp ? { fingerprint: node.fp } : {}),
    };
  }
  if (node.net === 'ws') {
    stream.wsSettings = { path: node.path || '/', headers: node.hostHeader ? { Host: node.hostHeader } : {} };
  } else if (node.net === 'grpc') {
    stream.grpcSettings = { serviceName: node.serviceName || '', multiMode: false };
  }
  return stream;
}

function buildProxyOutbound(node, outboundMark) {
  if (node.protocol === 'vless') {
    return {
      tag: 'proxy',
      protocol: 'vless',
      settings: {
        vnext: [
          {
            address: node.host,
            port: node.port,
            users: [
              {
                id: node.uuid,
                encryption: 'none',
                ...(node.flow ? { flow: node.flow } : {}),
              },
            ],
          },
        ],
      },
      streamSettings: buildStreamSettings(node, outboundMark),
    };
  }
  return {
    tag: 'proxy',
    protocol: 'trojan',
    settings: { servers: [{ address: node.host, port: node.port, password: node.password }] },
    streamSettings: buildStreamSettings(node, outboundMark),
  };
}

function buildXrayConfig(node, {
  socksPort,
  httpPort,
  withHttp = true,
  listenHosts = ['127.0.0.1'],
  lanListen = { hosts: [], username: '', password: '' },
  outboundMark = null,
  proxyOutbound = null,
}) {
  // One inbound per listen host: containers reach the host through a docker
  // bridge gateway (e.g. 172.17.0.1), while host-local tools use 127.0.0.1.
  const inbounds = [];
  for (const host of listenHosts) {
    inbounds.push({
      tag: `socks-in@${host}`,
      protocol: 'socks',
      listen: host,
      port: socksPort,
      settings: { auth: 'noauth', udp: false },
    });
    if (withHttp) {
      inbounds.push({
        tag: `http-in@${host}`,
        protocol: 'http',
        listen: host,
        port: httpPort,
        settings: {},
      });
    }
  }
  for (const host of lanListen.hosts ?? []) {
    const account = { user: lanListen.username, pass: lanListen.password };
    if (withHttp) {
      inbounds.push({
        tag: `http-lan@${host}`,
        protocol: 'http',
        listen: host,
        port: httpPort,
        settings: { accounts: [account] },
      });
    }
    inbounds.push({
      tag: `socks-lan@${host}`,
      protocol: 'socks',
      listen: host,
      port: socksPort,
      settings: { auth: 'password', accounts: [account], udp: false },
    });
  }
  return {
    log: { loglevel: 'warning' },
    inbounds,
    outbounds: [
      proxyOutbound ? withMark(proxyOutbound, outboundMark) : buildProxyOutbound(node, outboundMark),
      { tag: 'direct', protocol: 'freedom' },
    ],
    routing: {
      rules: [{ type: 'field', inboundTag: inbounds.map((i) => i.tag), outboundTag: 'proxy' }],
    },
  };
}

/** Read back the node currently described by xray.json (never exposes credentials). */
function readCurrentConfigNode() {
  try {
    const cfg = JSON.parse(fs.readFileSync(XRAY_CONFIG_PATH, 'utf8'));
    const proxy = (cfg.outbounds ?? []).find((o) => o.tag === 'proxy');
    if (!proxy) return null;
    if (proxy.protocol === 'vless') {
      const v = proxy.settings?.vnext?.[0];
      return v ? { protocol: 'vless', host: v.address, port: v.port } : null;
    }
    const s = proxy.settings?.servers?.[0];
    return s ? { protocol: proxy.protocol, host: s.address, port: s.port } : null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// probes: SOCKS5 connect + one HTTP request
// ---------------------------------------------------------------------------

function socksConnect(socksPort, destHost, destPort, timeoutMs) {
  return new Promise((resolve, reject) => {
    const sock = net.connect({ host: '127.0.0.1', port: socksPort });
    let buf = Buffer.alloc(0);
    let stage = 0;
    const timer = setTimeout(() => fail(new Error('socks timeout')), timeoutMs);
    const cleanup = () => {
      clearTimeout(timer);
      sock.removeAllListeners('data');
      sock.removeAllListeners('error');
      sock.removeAllListeners('connect');
    };
    const fail = (e) => {
      cleanup();
      sock.destroy();
      reject(e);
    };
    const ok = () => {
      cleanup();
      resolve(sock);
    };
    sock.on('error', (e) => fail(new Error(`socks connect: ${e.code ?? e.message}`)));
    sock.on('connect', () => sock.write(Buffer.from([0x05, 0x01, 0x00])));
    sock.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      if (stage === 0) {
        if (buf.length < 2) return;
        if (buf[0] !== 0x05 || buf[1] !== 0x00) return fail(new Error(`socks auth rejected (${buf[1]})`));
        buf = buf.subarray(2);
        stage = 1;
        const hostBuf = Buffer.from(destHost, 'utf8');
        sock.write(
          Buffer.concat([
            Buffer.from([0x05, 0x01, 0x00, 0x03, hostBuf.length]),
            hostBuf,
            Buffer.from([(destPort >> 8) & 0xff, destPort & 0xff]),
          ]),
        );
        return;
      }
      if (buf.length < 5) return;
      if (buf[0] !== 0x05) return fail(new Error('socks bad version'));
      if (buf[1] !== 0x00) return fail(new Error(`socks rep ${buf[1]}`));
      const atyp = buf[3];
      let need;
      if (atyp === 0x01) need = 10;
      else if (atyp === 0x04) need = 22;
      else if (atyp === 0x03) need = 7 + buf[4];
      else return fail(new Error(`socks atyp ${atyp}`));
      if (buf.length < need) return;
      ok();
    });
  });
}

function httpGetOverSocket(sock, { host, path: reqPath, useTls, timeoutMs }) {
  return new Promise((resolve, reject) => {
    let stream = sock;
    let settled = false;
    let text = '';
    let timer = null;
    const finish = (err, status) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        stream.destroy();
      } catch {
        /* ignore */
      }
      if (err) reject(err);
      else resolve(status);
    };
    const sendRequest = () => {
      stream.write(
        `GET ${reqPath} HTTP/1.1\r\nHost: ${host}\r\nUser-Agent: tg-proxy-probe\r\nAccept: */*\r\nConnection: close\r\n\r\n`,
      );
    };
    timer = setTimeout(() => finish(new Error('http timeout')), timeoutMs);
    if (useTls) {
      stream = tls.connect({ socket: sock, servername: host, ALPNProtocols: ['http/1.1'] });
      stream.on('secureConnect', sendRequest);
      stream.on('error', (e) => finish(new Error(`tls: ${e.code ?? e.message}`)));
    } else {
      stream.on('error', (e) => finish(new Error(`http: ${e.code ?? e.message}`)));
      sendRequest();
    }
    stream.on('data', (chunk) => {
      text += chunk.toString('latin1');
      const m = /^HTTP\/1\.[01] (\d{3})/.exec(text);
      if (m) finish(null, Number(m[1]));
    });
    stream.on('end', () => {
      const m = /^HTTP\/1\.[01] (\d{3})/.exec(text);
      if (m) finish(null, Number(m[1]));
      else finish(new Error('tunnel closed without a response'));
    });
  });
}

/** Probe through a SOCKS port: any HTTP status below 500 means the tunnel works. */
async function probeEndpoint({ socksPort, probeUrl, probeTimeoutMs }) {
  const started = process.hrtime.bigint();
  const elapsed = () => Math.round(Number(process.hrtime.bigint() - started) / 1e6);
  try {
    const u = new URL(probeUrl);
    const useTls = u.protocol === 'https:';
    const destPort = Number(u.port || (useTls ? 443 : 80));
    const sock = await socksConnect(socksPort, u.hostname, destPort, probeTimeoutMs);
    const status = await httpGetOverSocket(sock, {
      host: u.hostname,
      path: u.pathname || '/',
      useTls,
      timeoutMs: probeTimeoutMs,
    });
    return { ok: status >= 200 && status < 500, status, ms: elapsed() };
  } catch (e) {
    return { ok: false, error: scrub(e.message ?? e), ms: elapsed() };
  }
}

function waitForPort(port, timeoutMs) {
  return new Promise((resolve) => {
    const deadline = Date.now() + timeoutMs;
    const attempt = () => {
      const sock = net.connect({ host: '127.0.0.1', port });
      sock.once('connect', () => {
        sock.destroy();
        resolve(true);
      });
      sock.once('error', () => {
        sock.destroy();
        if (Date.now() > deadline) resolve(false);
        else setTimeout(attempt, 100);
      });
    };
    attempt();
  });
}

function stopChild(child) {
  return new Promise((resolve) => {
    if (!child || child.exitCode !== null || child.signalCode) return resolve();
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        /* ignore */
      }
    }, 1500);
    child.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
    try {
      child.kill('SIGTERM');
    } catch {
      clearTimeout(timer);
      resolve();
    }
  });
}

/** Write a throwaway config, `xray -test` it, run it, probe it, kill it. */
async function probeNode(node, index, cfg) {
  const socksPort = PROBE_PORT_BASE + (index % 500);
  const httpPort = socksPort + 500;
  const tmpPath = path.join(PROBE_DIR, `probe-${index}.json`);
  const base = { host: node.host, port: node.port, protocol: node.protocol };
  let child = null;
  try {
    writeFileAtomic(
      tmpPath,
      `${JSON.stringify(buildXrayConfig(node, { socksPort, httpPort }), null, 2)}\n`,
    );
    const test = spawnSync(cfg.xrayBin, ['-test', '-c', tmpPath], {
      encoding: 'utf8',
      timeout: 15000,
    });
    if (test.status !== 0) {
      return { ...base, ok: false, ms: 0, error: `xray -test failed: ${scrub(`${test.stdout ?? ''}${test.stderr ?? ''}`).trim().slice(0, 160)}` };
    }
    child = spawn(cfg.xrayBin, ['run', '-c', tmpPath], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stderrText = '';
    child.stderr.on('data', (c) => {
      if (stderrText.length < 4000) stderrText += c.toString('utf8');
    });
    child.stdout.on('data', () => {});
    const listening = await waitForPort(socksPort, 3000);
    if (!listening) {
      return { ...base, ok: false, ms: 0, error: `xray did not listen: ${scrub(stderrText).trim().slice(0, 160)}` };
    }
    const probe = await probeEndpoint({
      socksPort,
      probeUrl: cfg.probeUrl,
      probeTimeoutMs: cfg.probeTimeoutMs,
    });
    if (!probe.ok && !probe.error && probe.status) probe.error = `http ${probe.status}`;
    return { ...base, ok: probe.ok, status: probe.status, ms: probe.ms, ...(probe.ok ? {} : { error: probe.error ?? `http ${probe.status}` }) };
  } catch (e) {
    return { ...base, ok: false, ms: 0, error: scrub(e.message ?? e) };
  } finally {
    await stopChild(child);
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      /* already gone */
    }
  }
}

/** Stamp the fwmark onto an outbound object we did not build ourselves. */
function withMark(outbound, mark) {
  const copy = JSON.parse(JSON.stringify(outbound));
  copy.tag = 'proxy';
  if (Number.isInteger(mark) && mark > 0) {
    copy.streamSettings = { ...(copy.streamSettings ?? {}), sockopt: { ...(copy.streamSettings?.sockopt ?? {}), mark } };
  }
  return copy;
}

/**
 * The node v2rayA is currently running, straight out of the config it generated
 * for its own core. That panel is the single source of truth for node choice;
 * this only reads, never writes.
 */
function readV2rayaNode(cfg) {
  const r = spawnSync('docker', ['exec', cfg.v2raya.container, 'cat', cfg.v2raya.configPath], {
    encoding: 'utf8',
    timeout: 8000,
  });
  if (r.status !== 0) return { error: `docker exec failed (${(r.stderr ?? '').trim().split('\n')[0] || r.status})` };
  let conf;
  try {
    conf = JSON.parse(r.stdout);
  } catch {
    return { error: 'v2rayA config is not JSON' };
  }
  const outbounds = Array.isArray(conf.outbounds) ? conf.outbounds : [];
  const systemPorts = new Set([20170, 20171, 20172]);
  const inbound = (conf.inbounds ?? []).find((i) => systemPorts.has(i.port));
  let tag = null;
  if (inbound) {
    const rule = (conf.routing?.rules ?? []).find((x) => (x.inboundTag ?? []).includes(inbound.tag));
    tag = rule?.outboundTag ?? null;
  }
  let outbound = outbounds.find((o) => o.tag === tag) ?? outbounds.find((o) => o.tag === 'proxy');
  if (!outbound) return { error: 'no proxy outbound in v2rayA config' };
  const server = outbound.settings?.vnext?.[0] ?? outbound.settings?.servers?.[0];
  if (!server?.address) return { error: 'v2rayA outbound has no server address' };
  return { outbound, host: server.address, port: server.port, protocol: outbound.protocol };
}

// ---------------------------------------------------------------------------
// systemd helpers
// ---------------------------------------------------------------------------

function systemdEnv() {
  const env = { ...process.env };
  const uid = typeof process.getuid === 'function' ? process.getuid() : 1000;
  if (!env.XDG_RUNTIME_DIR) env.XDG_RUNTIME_DIR = `/run/user/${uid}`;
  if (!env.DBUS_SESSION_BUS_ADDRESS) env.DBUS_SESSION_BUS_ADDRESS = `unix:path=/run/user/${uid}/bus`;
  return env;
}

function systemctl(args, { timeout = 30000 } = {}) {
  const r = spawnSync('systemctl', ['--user', ...args], {
    encoding: 'utf8',
    timeout,
    env: systemdEnv(),
  });
  return {
    ok: r.status === 0,
    status: r.status,
    out: scrub(((r.stdout ?? '') + (r.stderr ?? '')).trim()),
  };
}

function serviceActive(unit) {
  const r = spawnSync('systemctl', ['--user', 'is-active', unit], { encoding: 'utf8', env: systemdEnv() });
  return (r.stdout ?? '').trim() === 'active';
}

function restartService(unit) {
  const r = systemctl(['restart', unit]);
  if (r.ok) info(`systemctl --user restart ${unit}: ok`);
  else warn(`systemctl --user restart ${unit}: failed (${r.out || r.status})`);
  return r.ok;
}

// ---------------------------------------------------------------------------
// sync orchestration
// ---------------------------------------------------------------------------

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function verifyLive(cfg, attempts = 6, timeoutMs = cfg.probeTimeoutMs) {
  for (let i = 0; i < attempts; i++) {
    const r = await probeEndpoint({ socksPort: cfg.socksPort, probeUrl: cfg.probeUrl, probeTimeoutMs: timeoutMs });
    if (r.ok) return r;
    if (i < attempts - 1) await sleep(1000);
  }
  return { ok: false, error: 'endpoint still unreachable' };
}

async function runSync(cfg, { reason, triggerEndpointOk }) {
  info(`sync start (reason=${reason})`);
  const beforeOk = triggerEndpointOk ?? (await probeEndpoint({ socksPort: cfg.socksPort, probeUrl: cfg.probeUrl, probeTimeoutMs: Math.min(4000, cfg.probeTimeoutMs) })).ok;
  info(`sync: current endpoint ${beforeOk ? 'healthy' : 'broken'}`);

  // v2rayA 面板优先：面板里选的是哪个节点，就用哪个节点建链路。
  if (cfg.preferV2raya) {
    const chosen = readV2rayaNode(cfg);
    if (chosen.error) {
      warn(`v2raya: cannot read its active node (${chosen.error}); falling back to the subscription scan`);
    } else {
      const label = `${chosen.protocol} ${chosen.host}:${chosen.port}`;
      info(`v2raya: panel selects ${label}`);
      const config = buildXrayConfig(null, {
        socksPort: cfg.socksPort,
        httpPort: cfg.httpPort,
        listenHosts: cfg.listenHosts,
        lanListen: cfg.lanListen,
        outboundMark: cfg.outboundMark,
        proxyOutbound: chosen.outbound,
      });
      writeFileAtomic(XRAY_CONFIG_PATH, `${JSON.stringify(config, null, 2)}\n`);
      const test = spawnSync(cfg.xrayBin, ['-test', '-c', XRAY_CONFIG_PATH], { encoding: 'utf8', timeout: 15000 });
      if (test.status !== 0) {
        warn(`v2raya: generated config rejected by xray (${(test.stderr ?? '').trim().split('\n').pop() || test.status}); falling back`);
      } else {
        restartService(PROXY_SERVICE);
        await sleep(2000);
        const live = await verifyLive(cfg);
        if (live.ok) {
          info(`v2raya: tunnel ok via ${label} (http ${live.status} in ${live.ms}ms)`);
          writeState({
            mode: 'v2raya',
            source: 'v2raya',
            node: { host: chosen.host, port: chosen.port, protocol: chosen.protocol },
            configPath: XRAY_CONFIG_PATH,
            lastError: null,
            tried: [],
          });
          await maybeRestartApp(beforeOk, true);
          return { mode: 'v2raya', endpointOk: true };
        }
        warn(`v2raya: ${label} not reachable through our tunnel; falling back to the subscription scan`);
      }
    }
  }

  let links;
  try {
    const body = await fetchSubscription(cfg);
    links = extractLinks(body);
    info(`sync: subscription ok, ${links.length} links`);
  } catch (e) {
    const msg = `subscription failed: ${scrub(e.message ?? e)}`;
    error(msg);
    const live = await ensurePreserved(cfg, msg, beforeOk);
    writeState({ mode: 'sticky', lastError: msg, node: readCurrentConfigNode() ?? readState()?.node ?? null });
    return { mode: 'sticky', endpointOk: live };
  }

  const { nodes, skipped } = parseCandidates(links);
  const skippedText = Object.entries(skipped)
    .map(([k, v]) => `${k}=${v}`)
    .join(' ');
  info(`sync: ${nodes.length} candidates after dedupe/filter (skipped ${skippedText || 'none'})`);
  if (nodes.length === 0) {
    const msg = `no usable candidate in subscription (skipped ${skippedText || 'none'})`;
    error(msg);
    const live = await ensurePreserved(cfg, msg, beforeOk);
    writeState({ mode: 'sticky', lastError: msg, node: readCurrentConfigNode() ?? null, tried: [] });
    return { mode: 'sticky', endpointOk: live };
  }

  const tried = [];
  for (const [i, node] of nodes.slice(0, MAX_CANDIDATES).entries()) {
    const r = await probeNode(node, i, cfg);
    tried.push(r);
    info(`probe ${i + 1}/${Math.min(nodes.length, MAX_CANDIDATES)} ${nodeLabel(node)} -> ${r.ok ? `ok ${r.ms}ms (http ${r.status})` : `fail ${r.ms}ms ${r.error ?? ''}`}`);
  }

  const winners = tried.filter((t) => t.ok).sort((a, b) => a.ms - b.ms);
  if (winners.length === 0) {
    const msg = `all ${tried.length} candidates failed`;
    error(msg);
    const live = await ensurePreserved(cfg, msg, beforeOk);
    writeState({ mode: 'sticky', lastError: msg, node: readCurrentConfigNode() ?? null, tried });
    return { mode: 'sticky', endpointOk: live };
  }

  const best = winners[0];
  const bestNode = nodes.find((n) => n.host === best.host && n.port === best.port && n.protocol === best.protocol);
  if (!bestNode) {
    const msg = 'internal: best node vanished from candidate list';
    error(msg);
    writeState({ mode: 'failed', lastError: msg, tried });
    return { mode: 'failed', endpointOk: beforeOk };
  }
  info(`sync: best node ${nodeLabel(bestNode)} (${best.ms}ms, http ${best.status})`);

  const previous = (() => {
    try {
      return fs.readFileSync(XRAY_CONFIG_PATH, 'utf8');
    } catch {
      return null;
    }
  })();
  const config = buildXrayConfig(bestNode, {
    socksPort: cfg.socksPort,
    httpPort: cfg.httpPort,
    listenHosts: cfg.listenHosts,
    lanListen: cfg.lanListen,
    outboundMark: cfg.outboundMark,
  });
  writeFileAtomic(XRAY_CONFIG_PATH, `${JSON.stringify(config, null, 2)}\n`);

  const testApplied = spawnSync(cfg.xrayBin, ['-test', '-c', XRAY_CONFIG_PATH], { encoding: 'utf8', timeout: 15000 });
  if (testApplied.status !== 0) {
    const msg = `written config rejected by xray -test: ${scrub(`${testApplied.stdout ?? ''}${testApplied.stderr ?? ''}`).trim().slice(0, 200)}`;
    error(msg);
    if (previous) {
      writeFileAtomic(XRAY_CONFIG_PATH, previous);
      warn('sync: restored previous xray.json after failed validation');
    }
    writeState({ mode: 'failed', lastError: msg, tried });
    return { mode: 'failed', endpointOk: beforeOk };
  }

  restartService(PROXY_SERVICE);
  await sleep(2000);
  const live = await verifyLive(cfg);
  if (!live.ok) {
    const msg = `new node did not pass live verification (${live.error ?? `http ${live.status}`})`;
    error(msg);
    if (previous) {
      writeFileAtomic(XRAY_CONFIG_PATH, previous);
      warn('sync: restored previous xray.json after failed live verification');
      restartService(PROXY_SERVICE);
      await sleep(2000);
    }
    writeState({ mode: 'failed', lastError: msg, node: readCurrentConfigNode() ?? null, tried });
    return { mode: 'failed', endpointOk: false };
  }

  info(`sync: live verification ok (http ${live.status} in ${live.ms}ms on 127.0.0.1:${cfg.socksPort})`);
  writeState({
    mode: 'synced',
    source: 'subscription',
    node: { host: bestNode.host, port: bestNode.port, protocol: bestNode.protocol },
    configPath: XRAY_CONFIG_PATH,
    lastError: null,
    tried,
  });
  await maybeRestartApp(beforeOk, live.ok);
  return { mode: 'synced', endpointOk: true, node: bestNode };
}

/**
 * Sticky path: keep the existing xray.json untouched, but make sure the xray
 * service is actually running it so a stopped/ crashed proxy still self-heals.
 */
async function ensurePreserved(cfg, reason, beforeOk) {
  warn(`sticky: keeping previous xray.json (${reason})`);
  if (!fs.existsSync(XRAY_CONFIG_PATH)) {
    error('sticky: no previous xray.json to fall back to');
    return false;
  }
  const active = serviceActive(PROXY_SERVICE);
  if (!active) {
    warn(`sticky: ${PROXY_SERVICE} is not active, restarting it with the preserved config`);
    restartService(PROXY_SERVICE);
    await sleep(2000);
  }
  const live = await verifyLive(cfg);
  if (live.ok) info(`sticky: preserved proxy still works (http ${live.status} in ${live.ms}ms)`);
  else {
    error(`sticky: preserved proxy does NOT work (${live.error ?? `http ${live.status}`})`);
    const hint = transparentProxyHint();
    if (hint) warn(`sticky: host has a transparent-proxy rule (${hint}); our outbound mark is 0x${(cfg.outboundMark ?? 0).toString(16)}, check for a routing loop`);
  }
  await maybeRestartApp(beforeOk, live.ok);
  return live.ok;
}

/**
 * A co-hosted transparent proxy (v2rayA) inserts `ip rule ... fwmark 0x40/0xc0
 * table 100`. Our outbound carries that mark, so it should bypass the redirect;
 * if the tunnel still fails while the rule is present, say so instead of
 * blaming the airport again.
 */
function transparentProxyHint() {
  const r = spawnSync('ip', ['rule', 'show'], { encoding: 'utf8', timeout: 3000 });
  if (r.status !== 0) return null;
  const hit = (r.stdout ?? '').split('\n').find((line) => /fwmark\s+0x40\/0xc0|lookup 100\b/.test(line));
  return hit ? hit.trim() : null;
}

async function maybeRestartApp(wasOk, isOk) {
  if (wasOk || !isOk) return;
  if (!serviceActive(APP_SERVICE)) {
    info(`recovery: ${APP_SERVICE} not active, skipping app restart`);
    return;
  }
  info(`recovery: proxy restored, restarting ${APP_SERVICE} to rebuild the Telegram session`);
  if (restartService(APP_SERVICE)) writeState({ lastRecoveryAt: new Date().toISOString() });
}

// ---------------------------------------------------------------------------
// entrypoint
// ---------------------------------------------------------------------------

async function main() {
  ensureDirs();
  const argv = process.argv.slice(2);
  const checkMode = argv.includes('--check');
  const onceMode = argv.includes('--once');
  if (!checkMode && !onceMode && argv.length > 0) {
    error(`unknown argument(s): ${argv.join(' ')} (supported: --once, --check)`);
    return 2;
  }

  let cfg;
  try {
    cfg = loadConfig();
  } catch (e) {
    error(e.message);
    return 1;
  }

  if (checkMode) {
    const probe = await probeEndpoint(cfg);
    if (probe.ok) {
      info(`check: proxy healthy (http ${probe.status} in ${probe.ms}ms on 127.0.0.1:${cfg.socksPort})`);
      if (cfg.preferV2raya) {
        const chosen = readV2rayaNode(cfg);
        const state = readState();
        const same = !chosen.error && state?.node && chosen.host === state.node.host && Number(chosen.port) === Number(state.node.port);
        if (!chosen.error && !same) {
          info(`check: v2rayA panel is on ${chosen.host}:${chosen.port} (we are on ${state?.node?.host ?? '?'}), following the panel`);
          await runSync(cfg, { reason: 'follow-panel', triggerEndpointOk: true });
        }
      }
      return 0;
    }
    warn(`check: proxy broken (${probe.error ?? `http ${probe.status}`}), running full sync`);
    const result = await runSync(cfg, { reason: 'check', triggerEndpointOk: false });
    if (result.endpointOk) {
      if (result.mode === 'sticky') warn('check: recovered with the preserved node (no fresh node in subscription)');
      if (result.mode === 'v2raya') info('check: recovered with the node selected in the v2rayA panel');
      return 0;
    }
    error('check: proxy still broken after sync');
    return 1;
  }

  const result = await runSync(cfg, { reason: 'once' });
  if (result.mode === 'synced' || result.mode === 'v2raya') return 0;
  warn(`sync finished in mode=${result.mode}; previous config kept`);
  return 1;
}

main().then(
  (code) => process.exit(code ?? 0),
  (e) => {
    error(`fatal: ${e?.stack ?? e}`);
    process.exit(1);
  },
);
