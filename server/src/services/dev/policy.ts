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

/** Plan §1/§4 E2: these surfaces always stay branch-only. */
const PROTECTED_PATHS: readonly ProtectedRule[] = [
  { pattern: /^server\/src\/services\/qq\//, reason: 'QQ 工作流模块' },
  { pattern: /^server\/src\/services\/dev\//, reason: 'Dev 执行器模块' },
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

const DESTRUCTIVE_SQL: readonly RegExp[] = [
  /\bDROP\s+(?:TABLE|COLUMN|INDEX|VIEW|TRIGGER)\b/i,
  /\bDELETE\s+FROM\b/i,
  /\bTRUNCATE\s+TABLE\b/i,
  /\bALTER\s+TABLE\b[^;]*\bDROP\b/i,
];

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

const SECRET_PATTERNS: readonly RegExp[] = [
  /(?:^|[^A-Za-z0-9_-])sk-[A-Za-z0-9_-]{8,}/,
  /\bgho_[A-Za-z0-9]{8,}/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\bAPP_SESSION_SECRET\s*[:=]\s*['"]?[^\s'"]{8,}/,
  /\bQQ_LLM_API_KEY\s*[:=]\s*['"]?[^\s'"]{8,}/,
  /\bQQ_(?:BOT_)?(?:APP_)?SECRET\s*[:=]\s*['"]?[^\s'"]{8,}/,
  /\b(?:api[_-]?key|client[_-]?secret|access[_-]?token)\s*[:=]\s*['"][A-Za-z0-9_./+-]{24,}['"]/i,
];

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
    if (FORBIDDEN_PATH_PATTERNS.some((pattern) => pattern.test(filePath))) {
      addViolation(`forbidden_path:${filePath}`, `禁止修改 ${filePath}`);
    }

    if (LOCK_FILES.has(filePath)) {
      addViolation('dependency_change', '禁止变更依赖锁文件');
    }
    // Any package.json edit is rejected: even a metadata/script change can alter
    // install/build behavior, which the dev agent must never do unattended.
    if (filePath === 'package.json') {
      addViolation('package_json_changed', '禁止修改 package.json（含依赖、脚本与版本）');
    }

    if (/^server\/src\/db\/migrations\//.test(filePath) && filePath.endsWith('.sql')) {
      if (file.status === 'deleted') {
        addViolation('migration_deleted', `禁止删除迁移 ${filePath}`);
      } else if (file.status === 'modified' || file.status === 'renamed') {
        addViolation('migration_modified', `禁止修改已有迁移 ${filePath}`);
      } else if (file.status === 'added') {
        const sql = addedLinesForFile(input.diffText, filePath).join('\n');
        if (isUnsafeMigrationSql(sql)) {
          addViolation('migration_unsafe', `迁移只能新增表/索引/列：${filePath}`);
        }
      }
    }

    const protectedRule = PROTECTED_PATHS.find((rule) => rule.pattern.test(filePath));
    if (protectedRule) {
      addBranchOnly(`触及受保护路径（${protectedRule.reason}）：${filePath}`);
    }
  }

  /* --------------------------------------------------------- destructive SQL */
  const destructive = changed.filter(
    (line) => line.kind === 'added' && DESTRUCTIVE_SQL.some((pattern) => pattern.test(line.text)),
  );
  if (destructive.length > 0) {
    addViolation('destructive_sql', '禁止删表/删列/删除数据');
  }

  /* ---------------------------------------------------------------- secrets */
  const leaked = changed.filter(
    (line) => line.kind === 'added' && SECRET_PATTERNS.some((pattern) => pattern.test(line.text)),
  );
  if (leaked.length > 0) {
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
