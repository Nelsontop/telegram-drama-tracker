import { existsSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { brotliCompressSync, constants as zlibConstants, gzipSync } from 'node:zlib';
import Fastify, {
  type FastifyBaseLogger,
  type FastifyInstance,
  type FastifyReply,
  type FastifyRequest,
} from 'fastify';
// @fastify/static v11 dropped the `SetHeadersResponse` export: `setHeaders` now
// receives the live `FastifyReply` (use `reply.header(...)`), not a raw
// `http.ServerResponse`, so the callback below no longer depends on plugin types.
import fastifyStatic from '@fastify/static';
import { loadConfig, type AppConfig } from './config.ts';
import { initRuntime } from './runtime.ts';
import { closeDb, initDb, isDbInitialized } from './db/index.ts';
import { getSessionAdmin } from './auth/store.ts';
import { isMutationAllowed, readSessionToken } from './auth/http.ts';
import { AppError, errors, toAppError } from './lib/errors.ts';
import { getAdapter } from './runtime.ts';
import { migrateLegacyPosterIndex } from './services/metadata/poster.ts';
import { reportIncident } from './services/incident.ts';

export interface BuildAppOptions {
  config?: AppConfig;
  configOverrides?: Partial<AppConfig>;
}

export interface BuiltApp {
  app: FastifyInstance;
  config: AppConfig;
}

const routesDir = path.join(import.meta.dirname, 'routes');

/**
 * Node 主版本守卫（warn，不阻断）：`engines` 只在安装时提示，跑起来的进程仍可能
 * 是 25/26。本项目依赖 `node:sqlite` 的 `DatabaseSync` 与 strip-only TS，两者都只在
 * Node 24 上验证过，所以不匹配时在启动日志里留一条 warn，方便把「环境不对」和
 * 「代码回归」区分开；不影响启动，也不改变任何接口行为。
 */
const SUPPORTED_NODE_MAJOR = 24;
const SUPPORTED_NODE_RANGE = `>=${SUPPORTED_NODE_MAJOR} <${SUPPORTED_NODE_MAJOR + 1}`;
let nodeVersionWarned = false;

function warnOnUnsupportedNode(log: FastifyBaseLogger): void {
  if (nodeVersionWarned) return;
  const major = Number.parseInt(process.versions.node.split('.')[0] ?? '', 10);
  if (major === SUPPORTED_NODE_MAJOR) return;
  nodeVersionWarned = true;
  log.warn(
    {
      node: process.versions.node,
      expected: SUPPORTED_NODE_RANGE,
      abi: process.versions.modules,
    },
    `Node 主版本超出 engines 范围（当前 ${process.versions.node}，要求 ${SUPPORTED_NODE_RANGE}）：node:sqlite 与 strip-only TS 只在 Node ${SUPPORTED_NODE_MAJOR} 上验证过，继续启动，但排查问题时先排除运行时版本差异`,
  );
}

function isPublicApi(method: string, urlPath: string, allowTestRoutes: boolean): boolean {
  if (urlPath.startsWith('/api/_test/')) return allowTestRoutes;
  if (urlPath === '/api/health' || urlPath.startsWith('/api/health/')) return true;
  if (urlPath === '/api/setup/status') return true;
  if (urlPath === '/api/setup' && method === 'POST') return true;
  if (urlPath === '/api/setup/environment' && method === 'GET') return true;
  if (urlPath === '/api/setup/environment/install' && method === 'POST') return true;
  if (urlPath === '/api/auth/login' && method === 'POST') return true;
  if (urlPath === '/api/auth/logout' && method === 'POST') return true;
  return false;
}

/** Vite emits content-hashed files under /assets, so they can be cached forever. */
const HASHED_ASSET_CACHE_CONTROL = 'public, max-age=31536000, immutable';
const HTML_CACHE_CONTROL = 'no-cache';

function applyStaticHeaders(reply: FastifyReply, filePath: string, staticRoot: string): void {
  // Judge by the path relative to the static root: ancestor directories of the
  // deployment may themselves be named "assets" and must not make index.html
  // immutable. Pre-compressed siblings keep working because their paths still
  // start with "assets/".
  const rel = path.relative(staticRoot, filePath).split(path.sep).join('/');
  const hashed = rel.startsWith('assets/');
  reply.header('cache-control', hashed ? HASHED_ASSET_CACHE_CONTROL : HTML_CACHE_CONTROL);
  reply.header('vary', 'Accept-Encoding');
}

/** Respond to a missing static asset without falling back to the SPA document. */
function sendMissingAsset(reply: FastifyReply): void {
  void reply
    .code(404)
    .header('cache-control', 'no-store')
    .type('text/plain; charset=utf-8')
    .send('Not Found');
}

function isAssetPath(urlPath: string): boolean {
  return urlPath === '/assets' || urlPath.startsWith('/assets/');
}

export async function buildApp(options: BuildAppOptions = {}): Promise<BuiltApp> {
  const config = options.config ?? loadConfig(options.configOverrides ?? {});
  await initRuntime(config);
  if (!isDbInitialized()) initDb(path.join(config.dataDir, 'app.db'));
  // One-shot import of the legacy poster index (safe when the file is absent).
  await migrateLegacyPosterIndex(config.dataDir);

  const app = Fastify({
    logger:
      config.logLevel === 'silent'
        ? false
        : { level: config.logLevel, redact: ['req.headers.cookie', 'req.headers.authorization'] },
    bodyLimit: 1024 * 1024,
  });

  warnOnUnsupportedNode(app.log);

  app.addHook('onRequest', async (request: FastifyRequest, reply: FastifyReply) => {
    const urlPath = request.url.split('?')[0] ?? '/';
    if (!urlPath.startsWith('/api/')) return;

    if (request.method !== 'GET' && request.method !== 'HEAD' && request.method !== 'OPTIONS') {
      if (!isMutationAllowed(request)) {
        await reply
          .code(403)
          .send({ error: { code: 'forbidden', message: '缺少同源客户端标记' } });
        return;
      }
    }
    if (isPublicApi(request.method, urlPath, config.allowTestRoutes)) return;

    const token = readSessionToken(request);
    const admin = token ? getSessionAdmin(token) : null;
    if (!admin) {
      await reply.code(401).send({ error: { code: 'unauthorized', message: '请先登录' } });
      return;
    }
    request.admin = admin;
  });

  /**
   * Compress JSON API payloads on the fly (>=1 KiB, GET/HEAD only). Static
   * assets are already pre-compressed by @fastify/static, and SSE hijacks the
   * reply so it never reaches this hook.
   */
  app.addHook('onSend', async (request: FastifyRequest, reply: FastifyReply, payload: unknown) => {
    if (request.method !== 'GET' && request.method !== 'HEAD') return payload;
    const contentType = reply.getHeader('content-type');
    if (typeof contentType !== 'string' || !contentType.toLowerCase().startsWith('application/json')) {
      return payload;
    }
    if (reply.getHeader('content-encoding')) return payload;
    if (typeof payload !== 'string' && !Buffer.isBuffer(payload)) return payload;
    const raw = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
    if (raw.length < 1024) return payload;

    const accepted = String(request.headers['accept-encoding'] ?? '').toLowerCase();
    const encoding = /\bbr\b/.test(accepted) ? 'br' : /\bgzip\b/.test(accepted) ? 'gzip' : null;
    if (!encoding) return payload;

    const compressed =
      encoding === 'br'
        ? brotliCompressSync(raw, {
            params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 4 },
          })
        : gzipSync(raw, { level: 6 });
    void reply.header('content-encoding', encoding);
    void reply.header('vary', 'Accept-Encoding');
    void reply.header('content-length', compressed.length);
    return compressed;
  });

  app.setErrorHandler((error: unknown, request: FastifyRequest, reply: FastifyReply) => {
    const appError =
      error instanceof AppError
        ? error
        : (error as { statusCode?: number; code?: string }).statusCode === 400
          ? errors.badRequest('请求格式不合法')
          : toAppError(error);
    if (appError.statusCode >= 500) {
      request.log.error({ err: error }, 'request failed');
      // Every 5xx becomes one event + one P0 alert, keyed by the route template
      // (not the concrete url) so `GET /api/tasks/12` and `/13` fold together.
      reportIncident({
        kind: 'incident.http_5xx',
        title: '接口请求异常',
        error,
        context: {
          location: `${request.method} ${request.routeOptions?.url ?? request.url}`,
          status: appError.statusCode,
          method: request.method,
          route: request.routeOptions?.url ?? request.url,
        },
        dedupeExtra: `${request.method} ${request.routeOptions?.url ?? request.url} ${appError.statusCode}`,
      });
    }
    void reply.code(appError.statusCode).send({
      error: {
        code: appError.code,
        message: appError.message,
        ...(appError.details === undefined ? {} : { details: appError.details }),
      },
    });
  });

  if (existsSync(path.join(config.staticDir, 'index.html'))) {
    await app.register(fastifyStatic, {
      root: config.staticDir,
      prefix: '/',
      index: ['index.html'],
      wildcard: true,
      // Headers come from setHeaders so send() cannot override them.
      cacheControl: false,
      // Serve pre-built .br/.gz siblings (scripts/precompress-assets.mjs).
      preCompressed: true,
      setHeaders: (res, filePath) => applyStaticHeaders(res, filePath, config.staticDir),
    });
    app.setNotFoundHandler((request, reply) => {
      const urlPath = request.url.split('?')[0] ?? '/';
      if (urlPath.startsWith('/api/')) {
        void reply.code(404).send({ error: { code: 'not_found', message: '接口不存在' } });
        return;
      }
      if (isAssetPath(urlPath)) {
        sendMissingAsset(reply);
        return;
      }
      void reply.code(200).sendFile('index.html');
    });
  } else {
    app.setNotFoundHandler((request, reply) => {
      const urlPath = request.url.split('?')[0] ?? '/';
      if (urlPath.startsWith('/api/')) {
        void reply.code(404).send({ error: { code: 'not_found', message: '接口不存在' } });
        return;
      }
      if (isAssetPath(urlPath)) {
        sendMissingAsset(reply);
        return;
      }
      void reply
        .code(404)
        .type('text/plain; charset=utf-8')
        .send('前端尚未构建：请先运行 npm run build:web');
    });
  }

  await registerRoutes(app);

  app.addHook('onClose', async () => {
    try {
      await getAdapter().shutdown();
    } catch {
      /* adapter may already be closed */
    }
    closeDb();
  });

  return { app, config };
}

async function registerRoutes(app: FastifyInstance): Promise<void> {
  const files = readdirSync(routesDir)
    .filter((file) => file.endsWith('.ts') && !file.startsWith('_') && file !== 'index.ts')
    .sort();
  for (const file of files) {
    const module = (await import(pathToFileURL(path.join(routesDir, file)).href)) as {
      register?: (instance: FastifyInstance) => void | Promise<void>;
      default?: (instance: FastifyInstance) => void | Promise<void>;
    };
    const register = module.register ?? module.default;
    if (!register) continue;
    await register(app);
  }
  const testRoutesPath = path.join(routesDir, '_test.ts');
  if (existsSync(testRoutesPath)) {
    const module = (await import(pathToFileURL(testRoutesPath).href)) as {
      register?: (instance: FastifyInstance) => void | Promise<void>;
    };
    if (module.register) await module.register(app);
  }
}
