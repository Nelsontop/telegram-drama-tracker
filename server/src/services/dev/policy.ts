/**
 * Slice 2A diff policy (plan §4 E2). Pure functions: the executor feeds git
 * output in, gets a verdict out. No filesystem access, no network.
 *
 * Distinctions that matter:
 *  - `ok=false`      → the change is forbidden; the job fails, nothing is pushed.
 *  - `branchOnly=true` → the change is allowed to exist on a branch, but Phase B/C
 *    auto-merge must never take it (protected path / risk surface).
 */

import path from 'node:path';

import type { DevDiffFile } from './git.ts';

export type DevDiffEntry = string | DevDiffFile;

export interface EvaluateDiffInput {
  files: DevDiffEntry[];
  diffText: string;
  /** Base ref, for reporting only. */
  baseRef?: string;
}

export interface EvaluateDiffResult {
  ok: boolean;
  branchOnly: boolean;
  /** Machine-readable codes, e.g. `forbidden_path:.env`. */
  violations: string[];
  /** Human-readable Chinese explanations, never containing secrets. */
  reasons: string[];
}

export const MAX_DIFF_FILES = 40;
export const MAX_DIFF_LINES = 3000;
/**
 * `npm run build:web` (vite root `web`, `outDir: '../public'`, then
 * `scripts/precompress-assets.mjs`) rewrites every hashed bundle plus gzip/br
 * siblings on each build. One page edit can therefore produce dozens of files
 * that are required for deployment (`public/` is tracked) but are not source
 * changes, so they get their own budget instead of sharing the source cap.
 */
export const MAX_GENERATED_FILES = 120;

/**
 * Build outputs of `build:web`. Vite empties `public/` and copies `web/public`
 * into it, so the icons/manifest are regenerated too; .gz/.br siblings from the
 * precompress step live under `public/assets/` and are covered by the prefix.
 */
const GENERATED_PATH_PATTERNS: readonly RegExp[] = [
  /^public\/assets(?:\/|$)/,
  /^public\/index\.html$/,
  /^public\/icons(?:\/|$)/,
  /^public\/manifest\.webmanifest$/,
];

interface ProtectedRule {
  pattern: RegExp;
  reason: string;
}

/** Paths a watchdog-originated auto-fix job may change without losing auto-merge. */
const WATCHDOG_OWNED_PATTERNS: readonly RegExp[] = [
  /^server\/src\/services\/watchdog\//,
  /^server\/src\/workers\/watchdog-worker\.ts$/,
  /^server\/src\/routes\/watchdog\.ts$/,
];

/** Plan §1/§4 E2: these surfaces always stay branch-only. */
const PROTECTED_PATHS: readonly ProtectedRule[] = [
  { pattern: /^server\/src\/services\/qq\//, reason: 'QQ 工作流模块' },
  { pattern: /^server\/src\/services\/dev\//, reason: 'Dev 执行器模块' },
  { pattern: /^server\/src\/services\/watchdog\//, reason: '自动值守模块' },
  { pattern: /^server\/src\/workers\/watchdog-worker\.ts$/, reason: '自动值守 worker' },
  { pattern: /^server\/src\/routes\/watchdog\.ts$/, reason: '自动值守路由' },
  { pattern: /^server\/src\/workers\/registry\.ts$/, reason: 'worker 注册表（值守 tick 绑定）' },
  { pattern: /^server\/src\/routes\/auth\.ts$/, reason: '认证路由' },
  { pattern: /^server\/src\/services\/settings\.ts$/, reason: '设置服务' },
  { pattern: /^server\/src\/routes\/settings\.ts$/, reason: '设置路由' },
  { pattern: /^server\/src\/services\/auth(?:\.ts|\/)/, reason: '认证/权限' },
  { pattern: /^server\/src\/lib\/auth(?:\.ts|\/)/, reason: '认证/权限' },
  {
    pattern: /^(?:package\.json|package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|yarn\.lock)$/,
    reason: '依赖清单',
  },
  { pattern: /^server\/src\/db\/migrations\//, reason: '数据库迁移' },
];

const LOCK_FILES = new Set([
  'package-lock.json',
  'npm-shrinkwrap.json',
  'pnpm-lock.yaml',
  'yarn.lock',
]);

const DEPENDENCY_SECTIONS =
  /^\s*"(?:dependencies|devDependencies|optionalDependencies|peerDependencies)"\s*:/;

/** package.json keys that are not dependencies (version bumps are allowed). */
const NON_DEPENDENCY_KEYS =
  /^(?:name|version|private|type|description|license|author|main|module|exports|bin|files|engines|scripts|allowScripts|packageManager|workspaces|repository|bugs|homepage|keywords)$/;

/**
 * Statements that are destructive anywhere, regardless of file scope. Scope
 * only softens `DELETE FROM`: scripts/migrations may never delete, while
 * runtime code may issue a *targeted* delete that carries a `WHERE` on the
 * same line (e.g. `DELETE FROM dev_jobs WHERE id = ? AND status NOT IN (…)`).
 */
const DESTRUCTIVE_SQL_ALWAYS: readonly RegExp[] = [
  /\bDROP\s+(?:TABLE|COLUMN|INDEX|VIEW|TRIGGER)\b/i,
  /\bTRUNCATE\s+TABLE\b/i,
  /\bALTER\s+TABLE\b[^;]*\bDROP\b/i,
];

const DELETE_FROM = /\bDELETE\s+FROM\b/i;
const WHERE_CLAUSE = /\bWHERE\b/i;

/**
 * Data scripts and migrations are held to the strict rule: any `DELETE FROM`
 * is rejected, with or without `WHERE` (they run against production data).
 */
function isScriptScope(filePath: string): boolean {
  return (
    filePath.startsWith('server/src/db/migrations/') ||
    filePath.startsWith('scripts/') ||
    filePath.endsWith('.sql')
  );
}

function isDestructiveSqlLine(line: string, strict: boolean): boolean {
  if (DESTRUCTIVE_SQL_ALWAYS.some((pattern) => pattern.test(line))) return true;
  if (!DELETE_FROM.test(line)) return false;
  return strict || !WHERE_CLAUSE.test(line);
}

/**
 * Additive migrations may only create tables/indexes or append columns. Any
 * other statement is rejected: the migrator already ran earlier migrations, so
 * rename/drop/rewrite is destructive in production.
 */
const SAFE_MIGRATION_STATEMENTS: readonly RegExp[] = [
  /^CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?[\w."`[\]-]+/i,
  /^CREATE\s+(?:UNIQUE\s+)?INDEX\s+(?:IF\s+NOT\s+EXISTS\s+)?[\w."`[\]-]+/i,
  /^ALTER\s+TABLE\s+[\w."`[\]-]+\s+ADD\s+(?:COLUMN\s+)?[\w."`[\]-]+/i,
];

const MIGRATION_DENIED_KEYWORDS =
  /\b(?:DROP|RENAME|DELETE|TRUNCATE|PRAGMA|ATTACH|DETACH|VACUUM|REINDEX|UPDATE|INSERT|REPLACE)\b/i;

/**
 * Secrets that are rejected in every file, including test fixtures: private
 * keys and the real credential env names.
 */
const SECRET_PATTERNS_ALWAYS: readonly RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\bAPP_SESSION_SECRET\s*[:=]\s*['"]?[^\s'"]{8,}/,
  /\bQQ_LLM_API_KEY\s*[:=]\s*['"]?[^\s'"]{8,}/,
  /\bQQ_(?:BOT_)?(?:APP_)?SECRET\s*[:=]\s*['"]?[^\s'"]{8,}/,
  /\b(?:api[_-]?key|client[_-]?secret|access[_-]?token)\s*[:=]\s*['"][A-Za-z0-9_./+-]{24,}['"]/i,
];

/**
 * Token-shaped secrets. Test files legitimately need fake keys, so these are
 * skipped for test paths. Outside tests, `sk-` values that are obvious
 * placeholders are still allowed.
 */
const GHO_TOKEN = /\bgho_[A-Za-z0-9]{8,}/;
const SK_TOKEN = /(?:^|[^A-Za-z0-9_-])(sk-[A-Za-z0-9_-]{8,})/g;
const SECRET_PLACEHOLDER = /example|dummy|fake|placeholder|redacted|your[_-]/i;

/** `server/test/**` or `*.test.[cm]?ts` — fixtures may contain fake tokens. */
function isTestPath(filePath: string): boolean {
  return /(?:^|\/)test\//.test(filePath) || /\.test\.[cm]?ts$/.test(filePath);
}

function hasTestExemptSecret(line: string): boolean {
  if (GHO_TOKEN.test(line)) return true;
  SK_TOKEN.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = SK_TOKEN.exec(line)) !== null) {
    const value = match[1] ?? '';
    if (!SECRET_PLACEHOLDER.test(value)) return true;
  }
  return false;
}

const FORBIDDEN_PATH_PATTERNS: readonly RegExp[] = [
  /(?:^|\/)\.env(?:\.|$)/,
  /^data(?:\/|$)/,
  /^logs(?:\/|$)/,
  /^artifacts(?:\/|$)/,
  /(?:^|\/)node_modules\//,
];

function normalizeFiles(files: DevDiffEntry[]): DevDiffFile[] {
  return files.map((file) =>
    typeof file === 'string' ? { path: file, status: 'modified' } : file,
  );
}

/**
 * Repo-relative posix path used by every policy check. Git normally emits
 * `a/b`, but `./`, `.//` and Windows separators must not let a path slip past
 * the generated/forbidden classification.
 */
function normalizeRepoPath(filePath: string): string {
  return path.posix.normalize(String(filePath ?? '').replace(/\\/g, '/'));
}

/**
 * The three watchdog-own code surfaces (`services/watchdog/**`,
 * `workers/watchdog-worker.ts`, `routes/watchdog.ts`). Only watchdog-originated
 * auto-fix jobs may auto-merge changes to these; every other task keeps the
 * `branchOnly` protection from `PROTECTED_PATHS`.
 */
export function isWatchdogOwnedPath(filePath: string): boolean {
  const normalized = normalizeRepoPath(filePath);
  return WATCHDOG_OWNED_PATTERNS.some((pattern) => pattern.test(normalized));
}

function isGeneratedPath(filePath: string): boolean {
  return GENERATED_PATH_PATTERNS.some((pattern) => pattern.test(filePath));
}

/**
 * Shared classifier for `build:web` outputs, normalizing the path first so
 * `.//public/...` or backslash variants classify the same way here and in
 * `evaluateDiff`. `verify.ts` imports this so generated assets are not treated
 * as unclassifiable paths (which would escalate a frontend-only change to L).
 */
export function isGeneratedAsset(file: string): boolean {
  return isGeneratedPath(normalizeRepoPath(file));
}

interface DiffLine {
  kind: 'added' | 'removed' | 'context';
  text: string;
}

/** Strip diff metadata so policy never mistakes `+++ b/x` for an added line. */
function changedLines(diffText: string): DiffLine[] {
  const lines: DiffLine[] = [];
  for (const raw of diffText.split('\n')) {
    if (
      raw.startsWith('diff --git ') ||
      raw.startsWith('index ') ||
      raw.startsWith('--- ') ||
      raw.startsWith('+++ ') ||
      raw.startsWith('@@') ||
      raw.startsWith('new file mode') ||
      raw.startsWith('deleted file mode') ||
      raw.startsWith('similarity index') ||
      raw.startsWith('rename from ') ||
      raw.startsWith('rename to ') ||
      raw.startsWith('\\ No newline')
    ) {
      continue;
    }
    if (raw.startsWith('+')) lines.push({ kind: 'added', text: raw.slice(1) });
    else if (raw.startsWith('-')) lines.push({ kind: 'removed', text: raw.slice(1) });
    else if (raw.startsWith(' ')) lines.push({ kind: 'context', text: raw.slice(1) });
  }
  return lines;
}

/**
 * True when the package.json hunk touches a dependency block. Lock files are
 * handled by the caller; this only inspects `dependencies`/`devDependencies`.
 */
export function hasDependencyChange(diffText: string): boolean {
  let inDependencies = false;
  for (const raw of diffText.split('\n')) {
    if (raw.startsWith('diff --git ') || raw.startsWith('+++ ') || raw.startsWith('--- ')) {
      inDependencies = false;
      continue;
    }
    if (raw.startsWith('@@')) continue;
    if (!/^[ +\-]/.test(raw)) continue;
    const marker = raw[0] ?? ' ';
    const content = raw.slice(1);
    if (DEPENDENCY_SECTIONS.test(content)) {
      // Adding/removing/replacing the section itself changes dependencies.
      if (marker !== ' ') return true;
      inDependencies = true;
      continue;
    }
    if (!inDependencies) continue;
    if (/^\s*\}\s*,?\s*$/.test(content)) {
      inDependencies = false;
      continue;
    }
    if (marker !== ' ' && /^\s*"[^"]+"\s*:/.test(content)) return true;
  }
  // Fallback for hunks whose context does not include the section header:
  // a changed `"name": "^1.2.3"` line next to a package.json diff. Metadata
  // keys (`version`, `scripts`, …) are excluded so a version bump is not a
  // dependency change.
  if (/[ab]\/package\.json/.test(diffText)) {
    for (const line of changedLines(diffText)) {
      if (line.kind === 'context') continue;
      const match = /^\s*"([^"]+)"\s*:\s*"[\^~<>]?\d[^"]*"\s*,?\s*$/.exec(line.text);
      if (!match) continue;
      const key = match[1] ?? '';
      if (!NON_DEPENDENCY_KEYS.test(key)) return true;
    }
  }
  return false;
}

/**
 * Added lines belonging to one file in a unified diff. Uses the `diff --git`
 * header (not `+++`, which may be quoted for unusual paths).
 */
function addedLinesForFile(diffText: string, filePath: string): string[] {
  const lines = diffText.split('\n');
  const added: string[] = [];
  let current: string | null = null;
  for (const raw of lines) {
    if (raw.startsWith('diff --git ')) {
      const match = /^diff --git a\/(.+) b\/(.+)$/.exec(raw);
      current = match?.[2] ?? null;
      continue;
    }
    if (current !== filePath) continue;
    if (
      raw.startsWith('+++ ') ||
      raw.startsWith('--- ') ||
      raw.startsWith('@@') ||
      raw.startsWith('index ') ||
      raw.startsWith('new file mode') ||
      raw.startsWith('\\ No newline')
    ) {
      continue;
    }
    if (raw.startsWith('+')) added.push(raw.slice(1));
  }
  return added;
}

/**
 * Added lines grouped by the `diff --git` target path, plus lines that precede
 * any file header. Policy needs the file to decide whether a `DELETE FROM` is
 * targeted app code or an unscoped data script; unattributed lines fail closed.
 */
function attributeAddedLines(diffText: string): {
  byFile: Map<string, string[]>;
  unattributed: string[];
} {
  const byFile = new Map<string, string[]>();
  const unattributed: string[] = [];
  let current: string | null = null;
  for (const raw of diffText.split('\n')) {
    if (raw.startsWith('diff --git ')) {
      const match = /^diff --git a\/(.+) b\/(.+)$/.exec(raw);
      current = match?.[2] ? normalizeRepoPath(match[2]) : null;
      continue;
    }
    if (
      raw.startsWith('+++ ') ||
      raw.startsWith('--- ') ||
      raw.startsWith('@@') ||
      raw.startsWith('index ') ||
      raw.startsWith('new file mode') ||
      raw.startsWith('deleted file mode') ||
      raw.startsWith('similarity index') ||
      raw.startsWith('rename from ') ||
      raw.startsWith('rename to ') ||
      raw.startsWith('\\ No newline')
    ) {
      continue;
    }
    if (!raw.startsWith('+')) continue;
    const text = raw.slice(1);
    if (current === null) {
      unattributed.push(text);
      continue;
    }
    const lines = byFile.get(current) ?? [];
    lines.push(text);
    byFile.set(current, lines);
  }
  return { byFile, unattributed };
}

/** Strip SQL comments, then split on `;` (SQLite has no nested statements here). */
function sqlStatements(text: string): string[] {
  const cleaned = text
    .replace(/--[^\n]*/g, ' ')
    .replace(/\/\*[\s\S]*?\*\//g, ' ');
  return cleaned
    .split(';')
    .map((statement) => statement.trim())
    .filter((statement) => statement !== '');
}

/**
 * Validate an added migration: every statement must be add-only. Returns true
 * when unsafe (a denied keyword or an unrecognized statement).
 */
export function isUnsafeMigrationSql(text: string): boolean {
  const raw = String(text ?? '');
  if (MIGRATION_DENIED_KEYWORDS.test(raw)) return true;
  const statements = sqlStatements(raw);
  if (statements.length === 0) return false;
  return statements.some(
    (statement) => !SAFE_MIGRATION_STATEMENTS.some((pattern) => pattern.test(statement)),
  );
}

export function evaluateDiff(input: EvaluateDiffInput): EvaluateDiffResult {
  const files = normalizeFiles(input.files);
  const violations: string[] = [];
  const reasons: string[] = [];
  let branchOnly = false;

  const addViolation = (code: string, reason: string): void => {
    if (!violations.includes(code)) violations.push(code);
    if (!reasons.includes(reason)) reasons.push(reason);
  };
  const addBranchOnly = (reason: string): void => {
    branchOnly = true;
    if (!reasons.includes(reason)) reasons.push(reason);
  };

  /* ---------------------------------------------------------------- limits */
  const entries = files.map((file) => ({
    file,
    repoPath: normalizeRepoPath(file.path),
  }));
  const sourceEntries = entries.filter((entry) => !isGeneratedPath(entry.repoPath));
  const generatedEntries = entries.filter((entry) => isGeneratedPath(entry.repoPath));

  if (sourceEntries.length > MAX_DIFF_FILES) {
    addViolation(
      'diff_too_many_files',
      `源码/文档改动 ${sourceEntries.length} 个（不含构建产物），超过上限 ${MAX_DIFF_FILES}`,
    );
  }
  if (generatedEntries.length > MAX_GENERATED_FILES) {
    addViolation(
      'diff_too_many_generated_files',
      `构建产物 ${generatedEntries.length} 个，超过上限 ${MAX_GENERATED_FILES}`,
    );
  }
  const lines = changedLines(input.diffText);
  const changed = lines.filter((line) => line.kind !== 'context');
  if (changed.length > MAX_DIFF_LINES) {
    addViolation('diff_too_large', `改动 ${changed.length} 行，超过上限 ${MAX_DIFF_LINES}`);
  }

  /* --------------------------------------------------------------- paths */
  for (const { file, repoPath: filePath } of entries) {
    // A rename touches both its source and target path. Check both with the
    // same rules so renaming a protected/forbidden file into an allowed path
    // cannot launder it (the target path stays checked as before).
    const checkedPaths = [filePath];
    if (file.from) {
      const sourcePath = normalizeRepoPath(file.from);
      if (sourcePath !== filePath) checkedPaths.push(sourcePath);
    }
    for (const checkedPath of checkedPaths) {
      if (FORBIDDEN_PATH_PATTERNS.some((pattern) => pattern.test(checkedPath))) {
        addViolation(`forbidden_path:${checkedPath}`, `禁止修改 ${checkedPath}`);
      }

      if (LOCK_FILES.has(checkedPath)) {
        addViolation('dependency_change', '禁止变更依赖锁文件');
      }
      // Any package.json edit is rejected: even a metadata/script change can
      // alter install/build behavior, which the dev agent must never do
      // unattended.
      if (checkedPath === 'package.json') {
        addViolation('package_json_changed', '禁止修改 package.json（含依赖、脚本与版本）');
      }

      if (/^server\/src\/db\/migrations\//.test(checkedPath) && checkedPath.endsWith('.sql')) {
        if (file.status === 'deleted') {
          addViolation('migration_deleted', `禁止删除迁移 ${checkedPath}`);
        } else if (file.status === 'modified' || file.status === 'renamed') {
          addViolation('migration_modified', `禁止修改已有迁移 ${checkedPath}`);
        } else if (file.status === 'added') {
          const sql = addedLinesForFile(input.diffText, checkedPath).join('\n');
          if (isUnsafeMigrationSql(sql)) {
            addViolation('migration_unsafe', `迁移只能新增表/索引/列：${checkedPath}`);
          }
        }
      }

      const protectedRule = PROTECTED_PATHS.find((rule) => rule.pattern.test(checkedPath));
      if (protectedRule) {
        addBranchOnly(`触及受保护路径（${protectedRule.reason}）：${checkedPath}`);
      }
    }
  }

  /* --------------------------------------------------------- destructive SQL */
  // Added lines are attributed per file: app code may delete with `WHERE`,
  // scripts/migrations may not delete at all. Unattributed lines fail closed
  // (strict when any touched file is script/migration scope).
  const attribution = attributeAddedLines(input.diffText);
  const entryPaths = new Set(entries.map((entry) => entry.repoPath));
  const unattributedLines = [...attribution.unattributed];
  for (const [filePath, added] of attribution.byFile) {
    if (!entryPaths.has(filePath)) unattributedLines.push(...added);
  }
  const strictScope = entries.some((entry) => isScriptScope(entry.repoPath));
  const destructive =
    entries.some((entry) =>
      (attribution.byFile.get(entry.repoPath) ?? []).some((line) =>
        isDestructiveSqlLine(line, isScriptScope(entry.repoPath)),
      ),
    ) || unattributedLines.some((line) => isDestructiveSqlLine(line, strictScope));
  if (destructive) {
    addViolation('destructive_sql', '禁止删表/删列/删除数据');
  }

  /* ---------------------------------------------------------------- secrets */
  const addedLines = changed
    .filter((line) => line.kind === 'added')
    .map((line) => line.text);
  const alwaysLeaked = addedLines.some((line) =>
    SECRET_PATTERNS_ALWAYS.some((pattern) => pattern.test(line)),
  );
  // Token-shaped secrets are exempt only inside test files; a placeholder
  // `sk-…` value is exempt anywhere. Unattributed lines are checked strictly.
  const tokenLeaked =
    entries.some(
      (entry) =>
        !isTestPath(entry.repoPath) &&
        (attribution.byFile.get(entry.repoPath) ?? []).some((line) => hasTestExemptSecret(line)),
    ) || unattributedLines.some((line) => hasTestExemptSecret(line));
  if (alwaysLeaked || tokenLeaked) {
    // Never echo the matched text: it may itself be the secret.
    addViolation('secret_leak', '检测到疑似密钥/凭据，禁止提交');
  }

  return {
    ok: violations.length === 0,
    branchOnly,
    violations,
    reasons,
  };
}
