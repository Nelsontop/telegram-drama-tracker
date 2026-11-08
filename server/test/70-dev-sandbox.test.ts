/**
 * Slice 2B1 — real bwrap isolation.
 *
 * These tests actually spawn `bwrap` (skipped only when the host has no bwrap or
 * no unprivileged user namespaces). They build a fake "live repo" next to the
 * job clone and assert the job can write its clone, read node_modules but not
 * write it, cannot see the live data/logs dirs or gh/ssh/OpenCode state, and can
 * still reach the loopback model proxy (network intentionally not unshared).
 */

import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, readFile, rmdir, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  LIVE_REPO_PROTECTED_DIRS,
  LIVE_REPO_ROOT,
  assertSafeBindSource,
  buildBwrapArgs,
  detectBwrapSupport,
  protectedHomePaths,
  redactBwrapArgs,
  runInSandbox,
} from '../src/services/dev/sandbox.ts';

const BWRAP = await detectBwrapSupport();
const skip = BWRAP.available ? false : `bwrap 不可用：${BWRAP.reason ?? 'unknown'}`;

interface Fixture {
  root: string;
  live: string;
  jobRepo: string;
  jobHome: string;
  nodeModules: string;
  logs: string;
}

async function createFixture(parent: string = os.tmpdir()): Promise<Fixture> {
  const root = await mkdtemp(path.join(parent, 'dev-sandbox-'));
  const live = path.join(root, 'live');
  const jobRepo = path.join(root, 'job', 'repo');
  const jobHome = path.join(root, 'job', 'home');
  const nodeModules = path.join(root, 'job', 'node_modules');
  const logs = path.join(root, 'job', 'logs');
  await mkdir(path.join(live, 'data'), { recursive: true });
  await mkdir(path.join(live, 'logs'), { recursive: true });
  await writeFile(path.join(live, 'data', 'app.db'), 'LIVE_DB_SECRET\n');
  await writeFile(path.join(live, 'logs', 'app.log'), 'LIVE_LOG_SECRET\n');
  await mkdir(jobRepo, { recursive: true });
  await mkdir(jobHome, { recursive: true });
  await mkdir(nodeModules, { recursive: true });
  await writeFile(path.join(nodeModules, 'marker.txt'), 'NODE_MODULES_OK\n');
  await mkdir(path.join(jobHome, '.config'), { recursive: true });
  await writeFile(path.join(jobHome, '.config', 'keep.txt'), 'keep\n');
  await mkdir(logs, { recursive: true });
  return { root, live, jobRepo, jobHome, nodeModules, logs };
}

function baseInput(fixture: Fixture, script: string) {
  return {
    jobRepo: fixture.jobRepo,
    nodeModules: fixture.nodeModules,
    jobHome: fixture.jobHome,
    nodeBin: process.execPath,
    command: '/bin/sh',
    args: ['-c', script],
    logDir: fixture.logs,
    logName: `sandbox-${Date.now()}-${Math.random().toString(36).slice(2)}.log`,
    timeoutMs: 30_000,
  };
}

/* ------------------------------------------------------------------- argv */

test('sandbox：assertSafeBindSource 显式拒绝 live 仓库、运行数据与凭据路径', () => {
  const home = '/home/example';
  const rejected = [
    LIVE_REPO_ROOT,
    path.join(LIVE_REPO_ROOT, 'server'),
    ...LIVE_REPO_PROTECTED_DIRS.map((dir) => path.join(LIVE_REPO_ROOT, dir)),
    path.join(LIVE_REPO_ROOT, 'data', 'dev', '1', 'repo'),
    path.join(home, '.ssh'),
    path.join(home, '.ssh', 'id_ed25519'),
    path.join(home, '.config', 'gh'),
    path.join(home, '.config', 'gh', 'hosts.yml'),
    path.join(home, '.config', 'opencode'),
    path.join(home, '.config', 'opencode', 'opencode.json'),
    path.join(home, '.local', 'share', 'opencode'),
    path.join(home, '.local', 'share', 'opencode', 'auth.json'),
    path.join(home, '.local', 'state', 'opencode'),
    path.dirname(LIVE_REPO_ROOT),
    home,
    '/',
  ];
  for (const source of rejected) {
    assert.throws(
      () => assertSafeBindSource(source, home),
      /沙箱拒绝绑定/,
      `必须拒绝 ${source}`,
    );
  }
  for (const allowed of [
    path.join(LIVE_REPO_ROOT, 'node_modules'),
    path.join(LIVE_REPO_ROOT, 'node_modules', 'fastify'),
    path.join(home, '.cache', 'opencode'),
    path.join(os.tmpdir(), 'drama-tracker-dev', '1', 'repo'),
  ]) {
    assert.doesNotThrow(() => assertSafeBindSource(allowed, home), `不应拒绝 ${allowed}`);
  }
});

test('sandbox：软链到 live node_modules 允许，软链到 live 其他目录仍拒绝', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dev-sandbox-symlink-'));
  // A symlink only resolves when its target exists; a fresh checkout has no
  // runtime dirs yet, so create the missing ones and remove them again.
  const createdTargets: string[] = [];
  try {
    for (const dir of LIVE_REPO_PROTECTED_DIRS) {
      const target = path.join(LIVE_REPO_ROOT, dir);
      if (existsSync(target)) continue;
      await mkdir(target, { recursive: true });
      createdTargets.push(target);
    }
    // Same shape as an acceptance clone: `verify/node_modules -> <live>/node_modules`.
    const allowed = [
      { name: 'node_modules', target: path.join(LIVE_REPO_ROOT, 'node_modules') },
      {
        name: 'node_modules-fastify',
        target: path.join(LIVE_REPO_ROOT, 'node_modules', 'fastify'),
      },
    ];
    for (const { name, target } of allowed) {
      const link = path.join(root, name);
      await symlink(target, link);
      assert.doesNotThrow(
        () => assertSafeBindSource(link),
        `软链到依赖树不应被拒绝：${link} -> ${target}`,
      );
    }

    const rejected = [
      { name: 'server', target: path.join(LIVE_REPO_ROOT, 'server') },
      { name: 'root', target: LIVE_REPO_ROOT },
      ...LIVE_REPO_PROTECTED_DIRS.map((dir) => ({
        name: dir,
        target: path.join(LIVE_REPO_ROOT, dir),
      })),
    ];
    for (const { name, target } of rejected) {
      const link = path.join(root, `reject-${name}`);
      await symlink(target, link);
      assert.throws(
        () => assertSafeBindSource(link),
        /沙箱拒绝绑定/,
        `软链到 ${target} 必须被拒绝：${link}`,
      );
    }
  } finally {
    await rm(root, { recursive: true, force: true });
    // Only drop the dirs this test created, and only if they are still empty.
    for (const created of createdTargets.reverse()) {
      try {
        await rmdir(created);
      } catch {
        /* not empty: leave it alone */
      }
    }
  }
});

test('sandbox：detectBwrapSupport 返回结构化的 available/code/reason', async () => {
  const support = await detectBwrapSupport();
  assert.equal(typeof support.available, 'boolean');
  if (support.available) {
    assert.equal(support.code, null);
    assert.equal(support.reason, null);
  } else {
    assert.equal(support.code, 'sandbox_unavailable');
    assert.ok(support.reason);
  }
});

test('sandbox：bwrap 不可用时 runInSandbox 标记 sandboxUnavailable 而非普通退出码', async () => {
  const fixture = await createFixture();
  try {
    // A fake bwrap that fails the way the real one does without userns.
    const fakeBwrap = path.join(fixture.root, 'bin', 'bwrap');
    await mkdir(path.dirname(fakeBwrap), { recursive: true });
    await writeFile(
      fakeBwrap,
      '#!/bin/sh\necho "bwrap: No permissions to creating new namespace" >&2\nexit 1\n',
      { encoding: 'utf8', mode: 0o755 },
    );
    const result = await runInSandbox({
      ...baseInput(fixture, 'true'),
      bwrapBin: fakeBwrap,
    });
    assert.equal(result.ok, false);
    assert.equal(result.sandboxUnavailable, true);
    assert.equal(result.exitCode, 1);
    const log = await readFile(result.logPath, 'utf8');
    assert.match(log, /sandbox_unavailable/);
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test('sandbox：bwrap 不存在时 sandboxUnavailable 且带 spawnError', async () => {
  const fixture = await createFixture();
  try {
    const result = await runInSandbox({
      ...baseInput(fixture, 'true'),
      bwrapBin: path.join(fixture.root, 'missing-bwrap'),
    });
    assert.equal(result.ok, false);
    assert.equal(result.sandboxUnavailable, true);
    assert.match(String(result.spawnError), /bwrap 可执行文件不存在/);
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test('sandbox：bwrap argv 使用隔离命名空间但不隔离网络，且不含受保护路径', async () => {
  const fixture = await createFixture();
  try {
    const args = await buildBwrapArgs({
      ...baseInput(fixture, 'true'),
      opencodeBin: process.execPath,
    });
    for (const flag of [
      '--die-with-parent',
      '--unshare-pid',
      '--unshare-uts',
      '--unshare-ipc',
      '--clearenv',
    ]) {
      assert.ok(args.includes(flag), `缺少 ${flag}: ${args.join(' ')}`);
    }
    assert.equal(args.includes('--unshare-net'), false, '必须保留网络给模型代理');

    const joined = args.join('\n');
    for (const protectedPath of protectedHomePaths()) {
      assert.equal(joined.includes(protectedPath), false, `不应绑定 ${protectedPath}`);
    }
    assert.equal(joined.includes(path.join(fixture.live, 'data')), false);
    assert.equal(joined.includes(path.join(fixture.live, 'logs')), false);

    // node_modules must be a read-only bind at <repo>/node_modules.
    const index = args.indexOf(fixture.nodeModules);
    assert.ok(index > 0);
    assert.equal(args[index - 1], '--ro-bind');
    assert.equal(args[index + 1], path.join(fixture.jobRepo, 'node_modules'));

    // HOME/XDG/TMP must point into the job home.
    for (const key of ['HOME', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'TMPDIR']) {
      const at = args.indexOf(key);
      assert.ok(at > 0, `缺少环境变量 ${key}`);
      assert.ok(
        (args[at + 1] ?? '').startsWith(fixture.jobHome),
        `${key} 未指向 jobHome：${args[at + 1]}`,
      );
    }

    const redacted = redactBwrapArgs(args);
    assert.equal(redacted.join(' ').includes('LIVE_DB_SECRET'), false);
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test('sandbox：bwrap argv 中 --tmpfs /tmp 先于所有 /tmp 下的 bind（生产无 TMPDIR）', async () => {
  // Explicit /tmp paths: the assertion must not depend on this process's TMPDIR.
  const jobRepo = '/tmp/drama-tracker-dev/123/repo';
  const jobHome = '/tmp/drama-tracker-dev/123/home';
  const args = await buildBwrapArgs({
    jobRepo,
    jobHome,
    nodeModules: '/tmp/drama-tracker-dev/123/node_modules',
    command: '/bin/true',
  });

  const tmpfsAt = args.indexOf('--tmpfs');
  assert.ok(tmpfsAt >= 0, `缺少 --tmpfs：${args.join(' ')}`);
  assert.equal(args[tmpfsAt + 1], '/tmp');
  const devAt = args.indexOf('--dev');
  const procAt = args.indexOf('--proc');
  assert.ok(devAt >= 0 && procAt >= 0, '--dev/--proc 必须存在');

  const bindFlags = new Set(['--bind', '--ro-bind', '--dev-bind', '--bind-try', '--ro-bind-try']);
  const binds: Array<{ index: number; flag: string; dest: string }> = [];
  for (let index = 0; index < args.length; index += 1) {
    const flag = args[index] ?? '';
    if (!bindFlags.has(flag)) continue;
    binds.push({ index, flag, dest: args[index + 2] ?? '' });
  }
  const underTmp = binds.filter((bind) => bind.dest.startsWith('/tmp/'));
  assert.ok(underTmp.length >= 3, `应至少有 repo/home/node_modules 三个 /tmp bind：${args.join(' ')}`);
  for (const bind of underTmp) {
    assert.ok(
      tmpfsAt < bind.index,
      `--tmpfs /tmp 必须先于 ${bind.flag} ${bind.dest}（下标 ${tmpfsAt} vs ${bind.index}）`,
    );
  }
  // All binds must come after the pseudo-filesystem setup, not just the /tmp ones.
  for (const bind of binds) {
    assert.ok(tmpfsAt < bind.index, `--tmpfs 必须先于 ${bind.flag} ${bind.dest}`);
    assert.ok(devAt < bind.index, `--dev 必须先于 ${bind.flag} ${bind.dest}`);
    assert.ok(procAt < bind.index, `--proc 必须先于 ${bind.flag} ${bind.dest}`);
  }
});

test('sandbox：bwrap 的 chdir/execvp 报错不归类为 sandbox_unavailable', async () => {
  const fixture = await createFixture();
  try {
    const cases = [
      "bwrap: Can't chdir to /tmp/drama-tracker-dev/1/repo: No such file or directory",
      "bwrap: Can't execvp /home/example/.opencode/bin/opencode: No such file or directory",
    ];
    for (const stderr of cases) {
      const fakeBwrap = path.join(fixture.root, `bin-${Math.random().toString(36).slice(2)}`, 'bwrap');
      await mkdir(path.dirname(fakeBwrap), { recursive: true });
      await writeFile(fakeBwrap, `#!/bin/sh\necho "${stderr}" >&2\nexit 1\n`, {
        encoding: 'utf8',
        mode: 0o755,
      });
      const result = await runInSandbox({ ...baseInput(fixture, 'true'), bwrapBin: fakeBwrap });
      assert.equal(result.ok, false);
      assert.equal(result.exitCode, 1);
      assert.equal(
        result.sandboxUnavailable,
        false,
        `普通 bwrap 运行错误不得判成沙箱不可用：${stderr}`,
      );
      assert.equal(result.sandboxReason ?? null, null);
      const log = await readFile(result.logPath, 'utf8');
      assert.match(log, /Can't (chdir|execvp)/);
      assert.equal(log.includes('sandbox_unavailable'), false);
    }
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test('sandbox：真实 userns 失败仍归类 sandbox_unavailable 并保留 bwrap 原因', async () => {
  const fixture = await createFixture();
  try {
    const stderr = 'bwrap: No permissions to creating new namespace, likely because the kernel does not allow non-privileged user namespaces';
    const fakeBwrap = path.join(fixture.root, 'bin-userns', 'bwrap');
    await mkdir(path.dirname(fakeBwrap), { recursive: true });
    await writeFile(fakeBwrap, `#!/bin/sh\necho "${stderr}" >&2\nexit 1\n`, {
      encoding: 'utf8',
      mode: 0o755,
    });
    const result = await runInSandbox({ ...baseInput(fixture, 'true'), bwrapBin: fakeBwrap });
    assert.equal(result.ok, false);
    assert.equal(result.sandboxUnavailable, true);
    assert.match(String(result.sandboxReason), /No permissions to creating new namespace/);
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test(
  'sandbox：真实 bwrap 下 live data/logs、gh、ssh、opencode 状态均不可读',
  { skip },
  async () => {
    const fixture = await createFixture();
    try {
      const probes = [
        path.join(fixture.live, 'data', 'app.db'),
        path.join(fixture.live, 'logs', 'app.log'),
        ...protectedHomePaths(),
      ];
      const script = [
        `live_db=0; cat "${path.join(fixture.live, 'data', 'app.db')}" >/dev/null 2>&1 && live_db=1`,
        `live_log=0; cat "${path.join(fixture.live, 'logs', 'app.log')}" >/dev/null 2>&1 && live_log=1`,
        ...probes
          .slice(2)
          .map(
            (probe, index) =>
              `p${index}=0; ls -a "${probe}" >/dev/null 2>&1 && p${index}=1`,
          ),
        `echo "LIVE_DB=$live_db LIVE_LOG=$live_log PROBES=${probes
          .slice(2)
          .map((_, index) => `$p${index}`)
          .join(',')}"`,
      ].join('; ');
      const result = await runInSandbox(baseInput(fixture, script));
      assert.equal(result.ok, true, JSON.stringify(result));
      const log = await readFile(result.logPath, 'utf8');
      assert.match(log, /LIVE_DB=0 LIVE_LOG=0/);
      const probeLine = /PROBES=([0-9,]+)/.exec(log)?.[1] ?? '';
      for (const value of probeLine.split(',')) assert.equal(value, '0');
    } finally {
      await rm(fixture.root, { recursive: true, force: true });
    }
  },
);

test('sandbox：jobRepo 可写、node_modules 只读、jobHome 可写', { skip }, async () => {
  const fixture = await createFixture();
  try {
    const script = [
      `echo repo-write > "${fixture.jobRepo}/out.txt" && echo REPO_WRITE=ok`,
      `test -s "${fixture.jobRepo}/out.txt" && echo REPO_READ=ok`,
      `cat "${path.join(fixture.jobRepo, 'node_modules')}/marker.txt"`,
      `echo blocked > "${path.join(fixture.jobRepo, 'node_modules')}/hack.txt" 2>/dev/null && echo NM_WRITE=1 || echo NM_WRITE=0`,
      `echo home-write > "$HOME/home.txt" && echo HOME_WRITE=ok`,
    ].join('; ');
    const result = await runInSandbox(baseInput(fixture, script));
    assert.equal(result.ok, true, JSON.stringify(result));
    const log = await readFile(result.logPath, 'utf8');
    assert.match(log, /REPO_WRITE=ok/);
    assert.match(log, /REPO_READ=ok/);
    assert.match(log, /NODE_MODULES_OK/);
    assert.match(log, /NM_WRITE=0/);
    assert.match(log, /HOME_WRITE=ok/);
    assert.equal(await readFile(path.join(fixture.jobRepo, 'out.txt'), 'utf8'), 'repo-write\n');
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test(
  'sandbox：job 目录位于 /tmp 时可启动、pwd 与写入（与进程 TMPDIR 无关）',
  { skip },
  async () => {
    // Production has no TMPDIR and creates job dirs under /tmp. Force that
    // layout explicitly so the test still covers it when TMPDIR is set.
    const fixture = await createFixture('/tmp');
    try {
      const script = [
        'pwd',
        `echo tmp-order-ok > "${fixture.jobRepo}/tmp-out.txt"`,
        'test -s "$PWD/tmp-out.txt" && echo TMP_WRITE=ok',
      ].join('; ');
      const result = await runInSandbox(baseInput(fixture, script));
      assert.equal(result.ok, true, JSON.stringify(result));
      assert.equal(result.sandboxUnavailable, false);
      const log = await readFile(result.logPath, 'utf8');
      assert.match(log, new RegExp(fixture.jobRepo.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
      assert.match(log, /TMP_WRITE=ok/);
      assert.equal(
        await readFile(path.join(fixture.jobRepo, 'tmp-out.txt'), 'utf8'),
        'tmp-order-ok\n',
      );
    } finally {
      await rm(fixture.root, { recursive: true, force: true });
    }
  },
);

test('sandbox：清空环境变量，只有白名单（HOME 指向 jobHome）', { skip }, async () => {
  const fixture = await createFixture();
  const canary = 'SANDBOX_ENV_CANARY';
  const previous = process.env[canary];
  process.env[canary] = 'leaked-value';
  try {
    const result = await runInSandbox(
      baseInput(fixture, 'echo HOME=$HOME; echo CANARY=${SANDBOX_ENV_CANARY:-unset}'),
    );
    assert.equal(result.ok, true, JSON.stringify(result));
    const log = await readFile(result.logPath, 'utf8');
    assert.match(log, new RegExp(`HOME=${fixture.jobHome.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
    assert.match(log, /CANARY=unset/);
  } finally {
    if (previous === undefined) delete process.env[canary];
    else process.env[canary] = previous;
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test('sandbox：可访问本地模型代理端口（网络未隔离）', { skip }, async () => {
  const fixture = await createFixture();
  const server = createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('proxy-pong');
  });
  try {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const address = server.address();
    const port = typeof address === 'object' && address ? address.port : 0;
    const script = [
      `node -e "fetch('http://127.0.0.1:${port}/ping').then(r=>r.text()).then(t=>console.log('FETCH='+t)).catch(e=>console.log('FETCH_ERROR'))"`,
    ].join('; ');
    const result = await runInSandbox(baseInput(fixture, script));
    assert.equal(result.ok, true, JSON.stringify(result));
    const log = await readFile(result.logPath, 'utf8');
    assert.match(log, /FETCH=proxy-pong/);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(fixture.root, { recursive: true, force: true });
  }
});
