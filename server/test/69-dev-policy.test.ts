/**
 * Slice 2A — diff policy (pure): forbidden paths, dependency/migration rules,
 * destructive SQL, secret patterns, protected paths and diff caps.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  diffFiles,
  diffText,
  redactCredentials,
  toGitError,
  type GitExec,
} from '../src/services/dev/git.ts';
import {
  evaluateDiff,
  hasDependencyChange,
  isUnsafeMigrationSql,
  isWatchdogOwnedPath,
  MAX_DIFF_FILES,
  MAX_DIFF_LINES,
  MAX_GENERATED_FILES,
} from '../src/services/dev/policy.ts';
import { selectVerification } from '../src/services/dev/verify.ts';

function has(input: Parameters<typeof evaluateDiff>[0], prefix: string): boolean {
  return evaluateDiff(input).violations.some((code) => code.startsWith(prefix));
}

/* ---------------------------------------------------------------- allowed */

test('policy：普通源码/测试/文档改动允许', () => {
  const result = evaluateDiff({
    files: ['server/src/services/coverage.ts', 'server/test/66-dev-jobs.test.ts', 'docs/x.md'],
    diffText: [
      'diff --git a/server/src/services/coverage.ts b/server/src/services/coverage.ts',
      '--- a/server/src/services/coverage.ts',
      '+++ b/server/src/services/coverage.ts',
      '@@ -1 +1 @@',
      '-const a = 1;',
      '+const a = 2;',
    ].join('\n'),
  });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.branchOnly, false);
  assert.deepEqual(result.violations, []);
});

test('policy：新增 additive migration 允许但强制 branch-only', () => {
  const result = evaluateDiff({
    files: [{ path: 'server/src/db/migrations/027_x.sql', status: 'added' }],
    diffText: [
      'diff --git a/server/src/db/migrations/027_x.sql b/server/src/db/migrations/027_x.sql',
      '+++ b/server/src/db/migrations/027_x.sql',
      '@@ -0,0 +1,2 @@',
      '+CREATE TABLE demo (id INTEGER PRIMARY KEY);',
      '+CREATE INDEX idx_demo ON demo (id);',
    ].join('\n'),
  });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.branchOnly, true);
  assert.ok(result.reasons.some((reason) => reason.includes('数据库迁移')));
});

/* -------------------------------------------------------------- forbidden */

test('policy：.env / data / logs / artifacts 一律禁止', () => {
  assert.ok(has({ files: ['.env'], diffText: '' }, 'forbidden_path'));
  assert.ok(has({ files: ['.env.production'], diffText: '' }, 'forbidden_path'));
  assert.ok(has({ files: ['data/app.db'], diffText: '' }, 'forbidden_path'));
  assert.ok(has({ files: ['data'], diffText: '' }, 'forbidden_path'));
  assert.ok(has({ files: ['logs/app.log'], diffText: '' }, 'forbidden_path'));
  assert.ok(has({ files: ['logs'], diffText: '' }, 'forbidden_path'));
  assert.ok(has({ files: ['artifacts/e2e/run/report.json'], diffText: '' }, 'forbidden_path'));
  assert.ok(has({ files: ['artifacts'], diffText: '' }, 'forbidden_path'));
  const result = evaluateDiff({ files: ['docs/ok.md'], diffText: '' });
  assert.equal(result.ok, true);
});

test('policy：package.json 任何改动都被拒绝（不只是依赖段）', () => {
  assert.ok(has({ files: ['package-lock.json'], diffText: '' }, 'dependency_change'));
  assert.ok(has({ files: ['pnpm-lock.yaml'], diffText: '' }, 'dependency_change'));
  assert.ok(has({ files: ['yarn.lock'], diffText: '' }, 'dependency_change'));

  const dependencyDiff = [
    'diff --git a/package.json b/package.json',
    '--- a/package.json',
    '+++ b/package.json',
    '@@ -3,6 +3,7 @@',
    '   "dependencies": {',
    '     "fastify": "^5.2.1",',
    '+    "left-pad": "^1.3.0",',
    '     "react": "^19.0.0"',
    '   }',
  ].join('\n');
  assert.equal(hasDependencyChange(dependencyDiff), true);
  assert.ok(has({ files: ['package.json'], diffText: dependencyDiff }, 'package_json_changed'));

  // Metadata/script-only edits are still rejected: any manifest change can
  // alter install/build behavior.
  const scriptDiff = [
    'diff --git a/package.json b/package.json',
    '--- a/package.json',
    '+++ b/package.json',
    '@@ -1,8 +1,8 @@',
    ' {',
    '-  "version": "0.1.0",',
    '+  "version": "0.1.1",',
    '   "scripts": {',
    '-    "test": "node --test"',
    '+    "test": "node --test --test-concurrency=1"',
    '   },',
    '   "dependencies": {',
    '     "fastify": "^5.2.1"',
    '   }',
  ].join('\n');
  assert.equal(hasDependencyChange(scriptDiff), false);
  const result = evaluateDiff({ files: ['package.json'], diffText: scriptDiff });
  assert.equal(result.ok, false, JSON.stringify(result));
  assert.ok(result.violations.includes('package_json_changed'));
  assert.equal(result.branchOnly, true);
});

test('policy：修改/删除已有迁移被拒绝', () => {
  const modified = evaluateDiff({
    files: [{ path: 'server/src/db/migrations/026_qq_dev_jobs.sql', status: 'modified' }],
    diffText: '+ALTER TABLE dev_jobs ADD COLUMN x TEXT;',
  });
  assert.equal(modified.ok, false);
  assert.ok(modified.violations.includes('migration_modified'));

  const deleted = evaluateDiff({
    files: [{ path: 'server/src/db/migrations/026_qq_dev_jobs.sql', status: 'deleted' }],
    diffText: '',
  });
  assert.equal(deleted.ok, false);
  assert.ok(deleted.violations.includes('migration_deleted'));
});

test('policy：删表/删列/DELETE FROM/TRUNCATE 被拒绝', () => {
  const cases = [
    '+DROP TABLE dev_jobs;',
    '+ALTER TABLE dev_jobs DROP COLUMN error;',
    '+DELETE FROM dev_jobs WHERE id = 1;',
    '+TRUNCATE TABLE dev_jobs;',
  ];
  for (const line of cases) {
    const result = evaluateDiff({ files: ['server/src/db/migrations/027_x.sql'], diffText: line });
    assert.equal(result.ok, false, line);
    assert.ok(result.violations.includes('destructive_sql'), line);
  }
});

/** One-file diff with a real `diff --git` header so lines are file-attributed. */
function fileDiff(
  filePath: string,
  added: string[],
  status: 'added' | 'modified' = 'modified',
): Parameters<typeof evaluateDiff>[0] {
  return {
    files: [{ path: filePath, status }],
    diffText: [
      `diff --git a/${filePath} b/${filePath}`,
      `--- ${status === 'added' ? '/dev/null' : `a/${filePath}`}`,
      `+++ b/${filePath}`,
      `@@ -0,0 +1,${added.length} @@`,
      ...added.map((line) => `+${line}`),
    ].join('\n'),
  };
}

test('policy：应用代码带 WHERE 的 DELETE 放行，无 WHERE 的 DELETE 拒绝', () => {
  const targeted = evaluateDiff(
    fileDiff('server/src/services/jobs-cleanup.ts', [
      "await del('DELETE FROM dev_jobs WHERE id = ? AND status NOT IN (?, ?)', id, 'queued', 'running');",
    ]),
  );
  assert.equal(targeted.ok, true, JSON.stringify(targeted));
  assert.equal(targeted.violations.includes('destructive_sql'), false);

  // The exact incident path (`services/dev` is protected → branch-only, but OK).
  const incident = evaluateDiff(
    fileDiff('server/src/services/dev/jobs.ts', [
      "run('DELETE FROM dev_jobs WHERE id = ? AND status NOT IN (?, ?, ?)', id, 'queued', 'running', 'testing');",
    ]),
  );
  assert.equal(incident.ok, true, JSON.stringify(incident));
  assert.equal(incident.branchOnly, true);

  const unscoped = evaluateDiff(
    fileDiff('server/src/services/jobs-cleanup.ts', ['await del("DELETE FROM dev_jobs;");']),
  );
  assert.equal(unscoped.ok, false, JSON.stringify(unscoped));
  assert.ok(unscoped.violations.includes('destructive_sql'));
});

test('policy：迁移/.sql/scripts 下带 WHERE 的 DELETE 仍拒绝', () => {
  const cases = [
    fileDiff('server/src/db/migrations/027_x.sql', ['DELETE FROM dev_jobs WHERE id = 1;']),
    fileDiff('ops/cleanup.sql', ['DELETE FROM dev_jobs WHERE id = 1;']),
    fileDiff('scripts/cleanup.mjs', ["await db.run('DELETE FROM dev_jobs WHERE id = 1');"]),
  ];
  for (const input of cases) {
    const result = evaluateDiff(input);
    assert.equal(result.ok, false, JSON.stringify(result));
    assert.ok(result.violations.includes('destructive_sql'), JSON.stringify(result.violations));
  }
});

test('policy：应用代码里 DROP/TRUNCATE/ALTER DROP 仍无条件拒绝', () => {
  for (const line of [
    'DROP TABLE dev_jobs;',
    'TRUNCATE TABLE dev_jobs;',
    'ALTER TABLE dev_jobs DROP COLUMN error;',
  ]) {
    const result = evaluateDiff(fileDiff('server/src/services/jobs-cleanup.ts', [line]));
    assert.equal(result.ok, false, line);
    assert.ok(result.violations.includes('destructive_sql'), line);
  }
});

test('policy：测试夹具的 sk-/gho_ 豁免，应用代码仍拒绝；占位符任意文件放行', () => {
  const testFile = 'server/test/77-dev-jobs-web.test.ts';
  const appFile = 'server/src/services/dev/jobs-web.ts';
  const fakeKeyLine = 'apiKey: sk-abcdef1234567890';

  const inTest = evaluateDiff(fileDiff(testFile, [fakeKeyLine]));
  assert.equal(inTest.ok, true, JSON.stringify(inTest));

  const appToken = evaluateDiff(fileDiff(appFile, [fakeKeyLine]));
  assert.equal(appToken.ok, false, JSON.stringify(appToken));
  assert.ok(appToken.violations.includes('secret_leak'));
  assert.ok(appToken.reasons.every((reason) => !reason.includes('abcdef1234567890')));

  const ghoInTest = evaluateDiff(fileDiff(testFile, ['const token = "gho_abcdefgh12345678";']));
  assert.equal(ghoInTest.ok, true, JSON.stringify(ghoInTest));

  const placeholder = evaluateDiff(fileDiff(appFile, ['const key = "sk-example-1234567890";']));
  assert.equal(placeholder.ok, true, JSON.stringify(placeholder));

  // Always-blocked secrets are not exempt in test files.
  for (const line of [
    'const key = "-----BEGIN RSA PRIVATE KEY-----";',
    'APP_SESSION_SECRET=abcdefgh12345678',
  ]) {
    const result = evaluateDiff(fileDiff(testFile, [line]));
    assert.equal(result.ok, false, line);
    assert.ok(result.violations.includes('secret_leak'), line);
    assert.ok(result.reasons.every((reason) => !reason.includes('abcdefgh')));
  }
});

function addedMigration(sql: string[]): Parameters<typeof evaluateDiff>[0] {
  return {
    files: [{ path: 'server/src/db/migrations/027_new.sql', status: 'added' }],
    diffText: [
      'diff --git a/server/src/db/migrations/027_new.sql b/server/src/db/migrations/027_new.sql',
      'new file mode 100644',
      '--- /dev/null',
      '+++ b/server/src/db/migrations/027_new.sql',
      `@@ -0,0 +1,${sql.length} @@`,
      ...sql.map((line) => `+${line}`),
    ].join('\n'),
  };
}

test('policy：新迁移只允许 CREATE TABLE/INDEX 与 ALTER TABLE ADD COLUMN', () => {
  const allowed = [
    addedMigration(['CREATE TABLE demo (id INTEGER PRIMARY KEY);', 'CREATE INDEX idx ON demo (id);']),
    addedMigration(['CREATE UNIQUE INDEX IF NOT EXISTS idx2 ON demo (id);']),
    addedMigration(['ALTER TABLE demo ADD COLUMN note TEXT;']),
    addedMigration(['-- 注释', 'CREATE TABLE IF NOT EXISTS demo2 (id INTEGER);']),
  ];
  for (const input of allowed) {
    const result = evaluateDiff(input);
    assert.equal(result.ok, true, `${input.diffText}\n${JSON.stringify(result.violations)}`);
  }

  const rejected = [
    ['DROP TABLE demo;'],
    ['ALTER TABLE demo RENAME TO demo_old;'],
    ['ALTER TABLE demo RENAME COLUMN a TO b;'],
    ['DELETE FROM demo;'],
    ['TRUNCATE TABLE demo;'],
    ['PRAGMA foreign_keys = OFF;'],
    ['CREATE TRIGGER trg AFTER INSERT ON demo BEGIN SELECT 1; END;'],
    ['UPDATE demo SET a = 1;'],
    ['INSERT INTO demo (a) VALUES (1);'],
    ['CREATE VIEW v AS SELECT 1;'],
  ];
  for (const sql of rejected) {
    const result = evaluateDiff(addedMigration(sql));
    assert.equal(result.ok, false, sql.join('\n'));
    assert.ok(
      result.violations.includes('migration_unsafe') ||
        result.violations.includes('destructive_sql'),
      sql.join('\n'),
    );
  }
  assert.equal(isUnsafeMigrationSql('PRAGMA user_version = 1;'), true);
  assert.equal(isUnsafeMigrationSql('CREATE TABLE demo (id INTEGER);'), false);
});

/* ------------------------------------------------------------- fail closed */

test('git：diffFiles/diffText 失败时 fail-closed（抛错而不是返回空）', async () => {
  const failingExec: GitExec = async () => ({
    ok: false,
    exitCode: 128,
    stdout: '',
    stderr: 'fatal: https://user:tok3n@example.com/repo.git denied',
    timedOut: false,
    spawnError: null,
  });
  await assert.rejects(() => diffFiles('/tmp', 'HEAD', failingExec), /读取 diff 文件列表失败/);
  await assert.rejects(() => diffText('/tmp', 'HEAD', failingExec), /读取 diff 内容失败/);
});

test('git：错误与 stderr 脱敏 remote URL 凭据', () => {
  const text = 'fatal: unable to access https://user:ghp_abcdefgh12345678@github.com/o/r.git';
  const redacted = redactCredentials(text);
  assert.equal(redacted.includes('ghp_abcdefgh12345678'), false);
  assert.equal(redacted.includes('user:'), false);
  assert.match(redacted, /https:\/\/\*\*\*@github\.com/);

  const error = toGitError(
    {
      ok: false,
      exitCode: 128,
      stdout: '',
      stderr: text,
      timedOut: false,
      spawnError: null,
    },
    'push 失败',
  );
  assert.equal(error.stderrTail.includes('ghp_'), false);
  assert.equal(error.stderrTail.includes('user:'), false);
});

/* -------------------------------------------------- verification mapping */

test('verify：selectVerification 按 AGENTS §7.2 映射 S/M/L', () => {
  const matcher = selectVerification(['server/src/services/matcher.ts']);
  assert.equal(matcher.level, 'M');
  for (const testFile of [
    'server/test/55-bare-episode-parse.test.ts',
    'server/test/51-size-floor-accept.test.ts',
    'server/test/03-catalog.test.ts',
    'server/test/18-quality-4k.test.ts',
    'server/test/28-movie-mode.test.ts',
  ]) {
    assert.ok(matcher.testFiles.includes(testFile), `missing ${testFile}`);
  }
  assert.ok(matcher.commands.some((command) => command.name === 'node-test'));
  assert.ok(matcher.commands.some((command) => command.name === 'tsc'));

  const docs = selectVerification(['docs/implementation/x.md']);
  assert.equal(docs.level, 'S');
  assert.equal(docs.commands.some((command) => command.name === 'node-test'), false);

  const shared = selectVerification(['server/src/app.ts']);
  assert.equal(shared.level, 'L');
  assert.ok(shared.commands.some((command) => command.name === 'npm-test'));

  const unknown = selectVerification(['server/src/unknown/module.ts']);
  assert.equal(unknown.level, 'L');

  const dev = selectVerification(['server/src/services/dev/agent.ts']);
  assert.equal(dev.level, 'M');
  assert.ok(dev.testFiles.includes('server/test/70-dev-sandbox.test.ts'));
  assert.ok(dev.testFiles.includes('server/test/71-dev-agent.test.ts'));

  const directTest = selectVerification(['server/test/69-dev-policy.test.ts']);
  assert.equal(directTest.level, 'S');
  assert.deepEqual(directTest.testFiles, ['server/test/69-dev-policy.test.ts']);

  const empty = selectVerification([]);
  assert.equal(empty.level, 'L');
});

test('verify：watchdog 模块/worker/路由映射（含路由用例 103）', () => {
  const module = selectVerification(['server/src/services/watchdog/tick.ts']);
  assert.equal(module.level, 'M');
  assert.deepEqual(module.testFiles, [
    'server/test/100-watchdog-rules.test.ts',
    'server/test/101-watchdog-store.test.ts',
    'server/test/102-watchdog-tick.test.ts',
    'server/test/103-watchdog-route.test.ts',
  ]);

  const worker = selectVerification(['server/src/workers/watchdog-worker.ts']);
  assert.equal(worker.level, 'M');
  assert.deepEqual(worker.testFiles, ['server/test/102-watchdog-tick.test.ts']);

  const route = selectVerification(['server/src/routes/watchdog.ts']);
  assert.equal(route.level, 'M');
  assert.deepEqual(route.testFiles, [
    'server/test/103-watchdog-route.test.ts',
    'server/test/00-smoke.test.ts',
    'server/test/01-access.test.ts',
  ]);
});

test('verify：仅构建产物（或含文档）按前端 S 验收，不判无法收窄', () => {
  const mixed = selectVerification([
    'web/src/pages/Settings.tsx',
    ...Array.from({ length: 52 }, (_, index) => `public/assets/chunk-${index}.js`),
  ]);
  assert.equal(mixed.level, 'S');
  assert.equal(mixed.buildWeb, true);
  assert.ok(mixed.commands.some((command) => command.name === 'tsc'));
  assert.ok(mixed.commands.some((command) => command.name === 'build-web'));
  assert.equal(mixed.commands.some((command) => command.name === 'npm-test'), false);
  assert.equal(mixed.reason.includes('无法收窄'), false);

  const generatedOnly = selectVerification(['public/assets/x.js', 'public/index.html']);
  assert.equal(generatedOnly.level, 'S');
  assert.equal(generatedOnly.buildWeb, true);
  assert.ok(generatedOnly.commands.some((command) => command.name === 'tsc'));
  assert.ok(generatedOnly.commands.some((command) => command.name === 'build-web'));
  assert.equal(generatedOnly.commands.some((command) => command.name === 'npm-test'), false);
  assert.equal(generatedOnly.reason.includes('无法收窄'), false);

  const generatedWithDocs = selectVerification([
    'public/assets/x.js',
    'docs/implementation/x.md',
  ]);
  assert.equal(generatedWithDocs.level, 'S');
  assert.equal(generatedWithDocs.buildWeb, true);
  assert.ok(generatedWithDocs.commands.some((command) => command.name === 'tsc'));
  assert.ok(generatedWithDocs.commands.some((command) => command.name === 'build-web'));
  assert.equal(generatedWithDocs.commands.some((command) => command.name === 'npm-test'), false);
  assert.equal(generatedWithDocs.reason.includes('无法收窄'), false);

  // Unknown/shared paths still escalate: build-output support must not soften them.
  assert.equal(selectVerification(['server/src/unknown/module.ts']).level, 'L');
  assert.equal(selectVerification(['server/src/app.ts']).level, 'L');
});

test('policy：密钥模式被拒绝且不回显内容', () => {
  const secrets = [
    '+const key = "sk-abcdefgh12345678";',
    '+const token = "gho_abcdefgh12345678";',
    '+-----BEGIN RSA PRIVATE KEY-----',
    '+APP_SESSION_SECRET=abcdefgh12345678',
    '+QQ_LLM_API_KEY=abcdefgh12345678',
    '+client_secret: "abcdefghijklmnopqrstuvwxyz012345"',
  ];
  for (const line of secrets) {
    const result = evaluateDiff({ files: ['server/src/foo.ts'], diffText: line });
    assert.equal(result.ok, false, line);
    assert.ok(result.violations.includes('secret_leak'), line);
    assert.ok(
      result.reasons.every((reason) => !reason.includes('abcdefgh')),
      'reasons 不得回显密钥',
    );
  }
});

/* ----------------------------------------------------------- branch-only */

test('policy：受保护路径强制 branch-only', () => {
  const protectedPaths = [
    'server/src/services/qq/workflow.ts',
    'server/src/services/dev/runner.ts',
    'server/src/routes/auth.ts',
    'server/src/services/settings.ts',
    'server/src/routes/settings.ts',
    'server/src/services/auth.ts',
    // 自动值守：检测/规则/状态机/worker/路由全部只能出分支，避免 agent 通过
    // 关闭检测或放宽阈值来「修复」异常。
    'server/src/services/watchdog/probe.ts',
    'server/src/services/watchdog/tick.ts',
    'server/src/workers/watchdog-worker.ts',
    'server/src/routes/watchdog.ts',
    'server/src/workers/registry.ts',
  ];
  for (const file of protectedPaths) {
    const result = evaluateDiff({ files: [file], diffText: '' });
    assert.equal(result.ok, true, file);
    assert.equal(result.branchOnly, true, file);
    assert.ok(result.reasons.some((reason) => reason.includes('受保护路径')), file);
  }
});

test('policy：isWatchdogOwnedPath 只认 watchdog 三个专属面', () => {
  const owned = [
    'server/src/services/watchdog/rules.ts',
    'server/src/services/watchdog/probe.ts',
    'server/src/workers/watchdog-worker.ts',
    'server/src/routes/watchdog.ts',
    './server/src/services/watchdog/tick.ts',
    'server\\src\\routes\\watchdog.ts',
  ];
  for (const file of owned) {
    assert.equal(isWatchdogOwnedPath(file), true, file);
  }
  const notOwned = [
    'server/src/workers/registry.ts',
    'server/src/services/dev/runner.ts',
    'server/src/services/qq/workflow.ts',
    'server/src/routes/auth.ts',
    'server/src/services/settings.ts',
    'server/src/services/watchdog-evil/rules.ts',
    'server/src/services/watchdog/../qq/workflow.ts',
  ];
  for (const file of notOwned) {
    assert.equal(isWatchdogOwnedPath(file), false, file);
  }
});

test('policy：rename 源路径同样受 forbidden/package/migration/protected 规则约束', () => {
  // 受保护源路径改名为 watchdog 专属目标路径：branchOnly 原因必须带源路径。
  const protectedRename = evaluateDiff({
    files: [
      {
        path: 'server/src/services/watchdog/rules.ts',
        status: 'renamed',
        from: 'server/src/workers/registry.ts',
      },
    ],
    diffText: [
      'diff --git a/server/src/workers/registry.ts b/server/src/services/watchdog/rules.ts',
      'similarity index 100%',
      'rename from server/src/workers/registry.ts',
      'rename to server/src/services/watchdog/rules.ts',
    ].join('\n'),
  });
  assert.equal(protectedRename.branchOnly, true);
  assert.ok(
    protectedRename.reasons.some((reason) => reason.includes('server/src/workers/registry.ts')),
    JSON.stringify(protectedRename.reasons),
  );

  // 禁止路径 / 锁文件 / package.json 作为 rename 源路径同样违规。
  const forbiddenRename = evaluateDiff({
    files: [{ path: 'docs/env-notes.md', status: 'renamed', from: '.env' }],
    diffText: '',
  });
  assert.equal(forbiddenRename.ok, false);
  assert.ok(forbiddenRename.violations.includes('forbidden_path:.env'));

  const lockRename = evaluateDiff({
    files: [{ path: 'docs/deps.md', status: 'renamed', from: 'package-lock.json' }],
    diffText: '',
  });
  assert.equal(lockRename.ok, false);
  assert.ok(lockRename.violations.includes('dependency_change'));

  const packageRename = evaluateDiff({
    files: [{ path: 'docs/package.md', status: 'renamed', from: 'package.json' }],
    diffText: '',
  });
  assert.equal(packageRename.ok, false);
  assert.ok(packageRename.violations.includes('package_json_changed'));

  // 迁移源路径 rename 出去仍按修改已有迁移拒绝。
  const migrationRename = evaluateDiff({
    files: [
      {
        path: 'server/src/services/coverage.ts',
        status: 'renamed',
        from: 'server/src/db/migrations/027_dev_automerge.sql',
      },
    ],
    diffText: '',
  });
  assert.equal(migrationRename.ok, false);
  assert.ok(migrationRename.violations.includes('migration_modified'));
});

/* ---------------------------------------------------------------- limits */

test('policy：diff 上限 40 文件 / 3000 行', () => {
  const manyFiles = Array.from({ length: MAX_DIFF_FILES + 1 }, (_, index) => `docs/f${index}.md`);
  assert.ok(has({ files: manyFiles, diffText: '' }, 'diff_too_many_files'));

  const atLimit = Array.from({ length: MAX_DIFF_FILES }, (_, index) => `docs/f${index}.md`);
  assert.equal(has({ files: atLimit, diffText: '' }, 'diff_too_many_files'), false);

  const bigDiff = Array.from({ length: MAX_DIFF_LINES + 1 }, (_, index) => `+line ${index}`).join(
    '\n',
  );
  assert.ok(has({ files: ['server/src/foo.ts'], diffText: bigDiff }, 'diff_too_large'));

  const okDiff = Array.from({ length: MAX_DIFF_LINES }, (_, index) => `+line ${index}`).join('\n');
  assert.equal(has({ files: ['server/src/foo.ts'], diffText: okDiff }, 'diff_too_large'), false);
});

/* -------------------------------------------------- generated build outputs */

function generatedAssets(count: number): string[] {
  return Array.from({ length: count }, (_, index) => `public/assets/chunk-${index}.js`);
}

test('policy：构建产物不占用源码 40 文件上限', () => {
  const result = evaluateDiff({
    files: ['web/src/pages/Settings.tsx', ...generatedAssets(60)],
    diffText: '',
  });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.violations.includes('diff_too_many_files'), false);
  assert.equal(result.violations.includes('diff_too_many_generated_files'), false);

  // Boundary: exactly MAX_GENERATED_FILES build outputs still pass.
  const atLimit = evaluateDiff({
    files: ['web/src/pages/Settings.tsx', ...generatedAssets(MAX_GENERATED_FILES)],
    diffText: '',
  });
  assert.equal(atLimit.ok, true, JSON.stringify(atLimit));
});

test('policy：构建产物超过独立上限报 diff_too_many_generated_files', () => {
  const result = evaluateDiff({
    files: ['web/src/pages/Settings.tsx', ...generatedAssets(MAX_GENERATED_FILES + 1)],
    diffText: '',
  });
  assert.equal(result.ok, false, JSON.stringify(result));
  assert.ok(result.violations.includes('diff_too_many_generated_files'));
  assert.equal(result.violations.includes('diff_too_many_files'), false);
  assert.ok(result.reasons.some((reason) => reason.includes(String(MAX_GENERATED_FILES))));
});

test('policy：public/index.html 计入构建产物而非源码', () => {
  const docsAtLimit = Array.from({ length: MAX_DIFF_FILES }, (_, index) => `docs/f${index}.md`);
  const withIndex = evaluateDiff({ files: [...docsAtLimit, 'public/index.html'], diffText: '' });
  assert.equal(withIndex.ok, true, JSON.stringify(withIndex));
  assert.equal(withIndex.violations.includes('diff_too_many_files'), false);

  const docsOver = Array.from({ length: MAX_DIFF_FILES + 1 }, (_, index) => `docs/f${index}.md`);
  const over = evaluateDiff({ files: [...docsOver, 'public/index.html'], diffText: '' });
  assert.equal(over.ok, false, JSON.stringify(over));
  assert.ok(over.violations.includes('diff_too_many_files'));
});

test('policy：构建产物路径归一化后才分类，且不绕过既有禁止规则', () => {
  const withNoise = evaluateDiff({
    files: [
      'web/src/pages/Settings.tsx',
      './/public/assets/chunk-0.js',
      './public/index.html',
      'public\\assets\\chunk-1.js',
      'public/manifest.webmanifest',
      'public/icons/icon-192.png',
    ],
    diffText: '',
  });
  assert.equal(withNoise.ok, true, JSON.stringify(withNoise));

  // `./` and backslashes must not let a forbidden path skip the check.
  assert.ok(has({ files: ['./.env'], diffText: '' }, 'forbidden_path'));
  assert.ok(has({ files: ['public\\assets\\..\\.env'], diffText: '' }, 'forbidden_path'));
  // Normalized (public/.env) still matches the `.env` rule; it must not be
  // silently counted as a build output instead.
  const escaped = evaluateDiff({ files: ['public/assets/../.env'], diffText: '' });
  assert.equal(escaped.ok, false, JSON.stringify(escaped));
  assert.ok(escaped.violations.some((code) => code.startsWith('forbidden_path:')));
});

test('policy：删除的行不计入新增密钥检测', () => {
  const result = evaluateDiff({
    files: ['server/src/foo.ts'],
    diffText: '-const key = "sk-abcdefgh12345678";',
  });
  assert.equal(result.ok, true);
});
