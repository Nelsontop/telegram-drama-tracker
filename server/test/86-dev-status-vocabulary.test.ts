/**
 * Slice arch2-07 / S8 — one dev-status vocabulary, one owner.
 *
 * The 25 dev job statuses used to be restated in six places and had already
 * drifted (Settings vs labels copy, and a web delete gate that disagreed with
 * `dev/jobs.ts`). `shared/taxonomy.ts` now owns the values and the groups;
 * `server/src/services/dev/types.ts` and `web/src/devStatus.ts` derive from it.
 * This suite fails as soon as either side, the deployed finalizer, or the
 * taxonomy's HEAD baseline disagree about the vocabulary.
 */

import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { run } from '../src/db/index.ts';
import {
  DEV_ACTIVE_STATUSES as SERVER_ACTIVE_STATUSES,
  DEV_JOB_STATUSES as SERVER_JOB_STATUSES,
  DEV_TERMINAL_STATUSES as SERVER_TERMINAL_STATUSES,
} from '../src/services/dev/types.ts';
import { createTestApp } from '../src/testing/harness.ts';
import {
  DELETE_BLOCKED_STATUSES,
  DEV_ACTIVE_STATUSES,
  DEV_JOB_STATUSES,
  DEV_JOB_STATUS_META,
  DEV_TERMINAL_STATUSES,
  canCancelDevJob,
  canDeleteDevJob,
  isDevTerminal,
} from '../../web/src/devStatus.ts';
import { devJobStatusMeta, taskStateMeta, verdictMeta } from '../../web/src/labels.ts';
import {
  CANDIDATE_VERDICTS,
  DEV_JOB_ABORT_STATES,
  DEV_JOB_GROUPS,
  DEV_JOB_STATES as TAXONOMY_DEV_JOB_STATES,
  DEV_JOB_TERMINAL_STATES as TAXONOMY_DEV_TERMINAL_STATES,
  QQ_COMMAND_STATES,
  TASK_GROUPS,
  TASK_MILESTONE_STATES,
  TASK_STATES,
  isCandidateVerdict,
} from '../../shared/taxonomy.ts';

/**
 * The value list as it stood before S8 — verbatim from the old hand-written
 * `DEV_JOB_STATUSES`: `git show HEAD:server/src/services/dev/types.ts`.
 * V2 of the slice contract: the set (and order) may not change.
 */
const HEAD_DEV_JOB_STATUSES = [
  'received',
  'clarifying',
  'queued',
  'provisioning',
  'running',
  'testing',
  'merging',
  'restarting',
  'verifying',
  'pushing',
  'succeeded',
  'push_failed',
  'deploy_failed',
  'branch_ready',
  'blocked',
  'superseded',
  'cancelled',
  'timed_out',
  'failed',
  'paused',
  'rolling_back',
  'rolled_back',
  'rollback_failed',
  'interrupted',
  'deploy_interrupted',
] as const;

/** The finalizer guards its own CLI entry, so importing it has no side effects. */
const finalizer = (await import(
  new URL('../../scripts/dev-finalizer.mjs', import.meta.url).href
)) as { TERMINAL_STATUSES: Set<string> };

interface JobBody {
  job: { id: number; status: string };
}

test('状态清单：web 与 server 的 25 个 dev 状态逐项一致', () => {
  assert.equal(DEV_JOB_STATUSES.length, 25);
  assert.deepEqual([...DEV_JOB_STATUSES], [...SERVER_JOB_STATUSES]);
  assert.equal(new Set(DEV_JOB_STATUSES).size, DEV_JOB_STATUSES.length, '清单内不得重复');
});

test('V2 基线：25 个 dev 状态与 HEAD 的值集合（含顺序）相同', () => {
  assert.deepEqual([...TAXONOMY_DEV_JOB_STATES], [...HEAD_DEV_JOB_STATUSES]);
  assert.deepEqual([...SERVER_JOB_STATUSES], [...HEAD_DEV_JOB_STATUSES]);
  assert.deepEqual([...DEV_JOB_STATUSES], [...HEAD_DEV_JOB_STATUSES]);
  assert.deepEqual([...TAXONOMY_DEV_TERMINAL_STATES], [...SERVER_TERMINAL_STATUSES]);
});

test('单一 owner：server 与 web 直接引用 taxonomy 的清单，不再各自拷贝', () => {
  assert.equal(SERVER_JOB_STATUSES, TAXONOMY_DEV_JOB_STATES);
  assert.equal(DEV_JOB_STATUSES, TAXONOMY_DEV_JOB_STATES);
});

test('能力入口：canDevJob 的 cancel / delete 与两张清单一致', () => {
  const terminal = new Set<string>(DEV_TERMINAL_STATUSES);
  const blocked = new Set<string>(DELETE_BLOCKED_STATUSES);
  for (const status of DEV_JOB_STATUSES) {
    assert.equal(canCancelDevJob(status), !terminal.has(status), `${status} cancel`);
    assert.equal(canDeleteDevJob(status), !blocked.has(status), `${status} delete`);
  }
});

test('终态清单：web、server 与 dev-finalizer 三方一致（finalizer 已改为引用 taxonomy）', () => {
  assert.deepEqual([...DEV_TERMINAL_STATUSES], [...SERVER_TERMINAL_STATUSES]);
  assert.deepEqual([...finalizer.TERMINAL_STATUSES], [...SERVER_TERMINAL_STATUSES]);
  // S8.6: the script builds its Set from the taxonomy tuple, so the *loaded*
  // order is the tuple order — an equality check that also proves derivation
  // (a hand-written copy could coincidentally hold the same members in another
  // order, which the assertions above would not catch).
  assert.deepEqual([...finalizer.TERMINAL_STATUSES], [...TAXONOMY_DEV_TERMINAL_STATES]);
});

test('dev-finalizer 不再自带终态字面量：改为 import shared/taxonomy.ts', () => {
  const source = readFileSync(
    new URL('../../scripts/dev-finalizer.mjs', import.meta.url),
    'utf8',
  );
  // The one import that replaced the local list.
  assert.match(
    source,
    /import \{ DEV_JOB_TERMINAL_STATES \} from '\.\.\/shared\/taxonomy\.ts';/,
    'finalizer 必须从 taxonomy 引入终态清单',
  );
  // The shape the old copy had; a re-listing is the regression this guards.
  assert.equal(
    /TERMINAL_STATUSES\s*=\s*new Set\(\s*\[/.test(source),
    false,
    'finalizer 不得再手写终态数组',
  );
  // Its Set is built from the imported tuple, not from another collection.
  assert.match(source, /TERMINAL_STATUSES = new Set\(DEV_JOB_TERMINAL_STATES\)/);
});

test('分组合法性：DEV_JOB_GROUPS 的每个分组成员都是合法 dev 状态', () => {
  const all = new Set<string>(DEV_JOB_STATUSES);
  // 与 `test/91` 的 `TASK_GROUPS` 循环同构：分组表是 taxonomy 的单一数据源，
  // 因此每个分组成员都必须落在 25 个状态里（新增分组不会悄悄带进非法值）。
  for (const [name, list] of Object.entries(DEV_JOB_GROUPS)) {
    assert.ok(list.length > 0, `${name} 分组不得为空`);
    for (const status of list as readonly string[]) {
      assert.ok(all.has(status), `${name} 清单含非法状态：${status}`);
    }
  }
});

test('中止分组：DEV_JOB_ABORT_STATES 与转移表原先的 ABORTS 逐项相同（含顺序）', () => {
  // `dev/types.ts` 用 `withAborts()` 把这五个状态追加到每条非终态边后面；顺序变了
  // 数组就变了（语义等价但不再是同一份表），所以这里连顺序一起钉住。
  assert.deepEqual(
    [...DEV_JOB_ABORT_STATES],
    ['blocked', 'superseded', 'cancelled', 'timed_out', 'failed'],
  );
});

test('活跃清单与终态互斥，且都是合法状态', () => {
  assert.deepEqual([...DEV_ACTIVE_STATUSES], [...SERVER_ACTIVE_STATUSES]);
  const all = new Set<string>(DEV_JOB_STATUSES);
  const terminal = new Set<string>(DEV_TERMINAL_STATUSES);
  for (const status of DEV_ACTIVE_STATUSES) {
    assert.ok(all.has(status), `活跃状态必须是合法状态：${status}`);
    assert.ok(!terminal.has(status), `活跃状态不能同时是终态：${status}`);
  }
  for (const status of DEV_TERMINAL_STATUSES) {
    assert.ok(all.has(status), `终态必须是合法状态：${status}`);
    assert.equal(isDevTerminal(status), true, status);
  }
  for (const status of DEV_JOB_STATUSES) {
    assert.equal(isDevTerminal(status), terminal.has(status), `${status} 的终态判定不一致`);
  }
});

test('标签表：每个状态恰好一条中文文案，labels 不再维护第二张表', () => {
  assert.deepEqual(Object.keys(DEV_JOB_STATUS_META).sort(), [...DEV_JOB_STATUSES].sort());
  for (const status of DEV_JOB_STATUSES) {
    const meta = DEV_JOB_STATUS_META[status];
    assert.ok(meta, `缺少文案：${status}`);
    assert.ok(meta.label.length > 0 && meta.label !== status, `${status} 必须有中文文案`);
    const resolved = devJobStatusMeta(status);
    assert.equal(resolved.label, meta.label, status);
    assert.equal(resolved.tone, meta.tone ?? 'gray', status);
  }
  // Unknown values stay visible instead of being swallowed.
  assert.deepEqual(devJobStatusMeta('not_a_status'), { label: 'not_a_status', tone: 'gray' });
});

test('awaiting_manual 是 task 状态：有中文文案，且不与 needs_review 混淆', () => {
  assert.equal(taskStateMeta('awaiting_manual').label, '待人工处理');
  assert.notEqual(taskStateMeta('awaiting_manual').label, taskStateMeta('needs_review').label);
  assert.ok(
    !(DEV_JOB_STATUSES as readonly string[]).includes('awaiting_manual'),
    'awaiting_manual 不是 dev 状态',
  );
});

test('删除闸门：web DELETE_BLOCKED_STATUSES 与 dev/jobs.ts 的实际拦截一致', async () => {
  const t = await createTestApp({ initialized: true });
  try {
    const login = await t.client.login('admin', 'test-password-123');
    assert.equal(login.status, 200);

    for (const status of DEV_JOB_STATUSES) {
      const created = await t.client.post('/api/dev/jobs', {
        title: `删除闸门 ${status}`,
        requestText: '校验删除闸门与状态清单一致',
      });
      assert.equal(created.status, 201, JSON.stringify(created.body));
      const id = (created.body as JobBody).job.id;
      // The public API has no status setter; write the fixture row directly.
      run('UPDATE dev_jobs SET status = ? WHERE id = ?', status, id);

      const blocked = DELETE_BLOCKED_STATUSES.includes(status);
      const response = await t.client.del(`/api/dev/jobs/${id}`);
      assert.equal(
        response.status,
        blocked ? 409 : 204,
        `${status} 期望 ${blocked ? '409 拒绝' : '204 允许'} 删除，实际 ${response.status}`,
      );
    }
  } finally {
    await t.close();
  }
});

test('里程碑分组：TASK_MILESTONE_STATES 与 qq/progress 原先的 Milestone 逐项相同', () => {
  // 顺序沿用原联合类型的书写顺序；值集合必须与 QQ 进度通知的三种推送一致。
  assert.deepEqual([...TASK_MILESTONE_STATES], ['completed', 'failed', 'needs_review']);
  for (const state of TASK_MILESTONE_STATES) {
    assert.ok((TASK_STATES as readonly string[]).includes(state), `${state} 必须是 task 状态`);
  }
});

test('候选 verdict 词表：三个值都有中文文案，未知值不发明文案', () => {
  assert.equal(CANDIDATE_VERDICTS.length, 3);
  for (const verdict of CANDIDATE_VERDICTS) {
    assert.equal(isCandidateVerdict(verdict), true, verdict);
    const meta = verdictMeta(verdict);
    assert.ok(/[\u4e00-\u9fa5]/.test(meta.label), `${verdict} 必须有中文文案`);
    assert.notEqual(meta.label, verdict, `${verdict} 不能显示裸 token`);
  }
  // Not a vocabulary value: `routes/dramas.ts` still accepts `?verdict=rejected`,
  // but no producer writes it into `candidates.verdict` (see the S8c report).
  assert.equal(isCandidateVerdict('rejected'), false);
  assert.deepEqual(verdictMeta('rejected'), { label: 'rejected', tone: 'gray' });
});

/* ------------------------------------------------ 全仓词表副本守门（S8b） */
/*
 * S8 只收口了**声明处**：值表进了 taxonomy，但五个读取方还各自留着一份同值
 * 清单（`dev/jobs.ts` 的 delete 闸门、`watchdog/rules.ts` 的活跃集、
 * `watchdog/tick.ts` 的活跃/升级集、`dev/notify.ts` 的通知联合、
 * `archive.ts` 的 outcome 联合）。本用例把「不许有第二份」变成可执行断言。
 * （tick.ts 的那份升级集已确认 0 引用，补丁里直接删除，见该文件注释。）
 *
 * 判据 = **值集合相等**：任何数组字面量或联合类型，只要它的元素全是状态字面量
 * 且集合等于某个 taxonomy 词表（全表或某个分组），就判失败。这条规则零误报——
 * 合法但不等于任何分组的子集/边表（`dev/types.ts` 的转移表与 `ABORTS`、
 * `dev/jobs.ts` 的 `LEASE_RECLAIM_STATUSES` / `EXECUTING_STATUSES`、QQ 里程碑、
 * watchdog 的 reconcile 状态对）都不命中，它们回答的是另一个问题。
 *
 * 边界（**已知限制，不是 bug**）：
 *  - 判据是「集合相等」，因此**派生集重新手写不会被抓**：像「终态 − `succeeded`」、
 *    「in-flight − active」这类组合没有对应的 taxonomy 分组，把它们抄成字面量数组后
 *    集合不等于任何分组。要收口就得先给该派生集在 taxonomy 里起个名字，本用例会自动
 *    接管（`VOCABULARIES` 直接读分组表）。
 *  - **spread 拼装的清单不在扫描范围**：`EXECUTING_STATUSES =
 *    [...LEASE_RECLAIM_STATUSES, 'restarting', …]` 不是纯字面量数组，字面量扫描按设计
 *    不判（它也不是任何分组的副本）。
 *
 * 白名单按契约：taxonomy 自身（owner）、`web/src/**`（派生转发，由本文件与 `test/91`
 * 的值一致性用例兜住）、`scripts/*.mjs`（`TERMINAL_STATUSES` 由本文件的三方对拍
 * 用例兜住）。扫描范围因此是 `server/src`（跳过 `db/migrations`），且**没有例外清单**：
 * 曾经唯一的例外（`matcher.ts` 的 `Verdict` 联合）已改为派生。
 */

const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url));

/** 递归列出 `server/src` 下的 `.ts`；跳过 `db/migrations`（那里的状态是 SQL 默认值）。 */
function listServerSources(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) {
      if (name === 'migrations') continue;
      listServerSources(full, out);
    } else if (name.endsWith('.ts')) {
      out.push(full);
    }
  }
  return out;
}

/**
 * 纯字面量数组/联合里的元素；混了表达式的一律返回 null（不判）。
 *
 * 清洗字符集必须包含联合类型的分隔符 `|`：`'a' | 'b'` 去掉字面量后只剩 `|`，
 * 漏掉它就会把每条 union 都判成「混了表达式」——守门用例的 union 分支会静默空转
 * （S8b 补丁前就是这个 bug：把 `dev/notify.ts` / `archive.ts` 的联合改回字面量，
 * 用例照样全绿）。
 */
function literalItems(body: string): string[] | null {
  const items = [...body.matchAll(/'([a-z_]+)'|"([a-z_]+)"/g)].map((match) => match[1] ?? match[2]);
  if (items.length === 0) return null;
  // `,` separates array items and `|` separates union members; anything left after
  // dropping both means the body held an expression (spread, call, …) → not a literal
  // list, so it is not judged.
  const rest = body.replace(/'[a-z_]+'|"[a-z_]+"/g, '').replace(/[,\s|]/g, '');
  return rest.length === 0 ? items : null;
}

/** 值表 + 每个分组：副本可以是全表，也可以是某个分组。 */
const VOCABULARIES: { name: string; values: readonly string[] }[] = [
  { name: 'TASK_STATES', values: TASK_STATES },
  ...Object.entries(TASK_GROUPS).map(([name, values]) => ({
    name: `TASK_GROUPS.${name}`,
    values: values as readonly string[],
  })),
  { name: 'DEV_JOB_STATES', values: TAXONOMY_DEV_JOB_STATES },
  ...Object.entries(DEV_JOB_GROUPS).map(([name, values]) => ({
    name: `DEV_JOB_GROUPS.${name}`,
    values: values as readonly string[],
  })),
  // The other two owners: candidate verdicts (4th vocabulary, S8c) and the QQ
  // command states (their producer gate is `test/122`; a hand-written copy of the
  // list is still a second declaration and must fail here too).
  { name: 'CANDIDATE_VERDICTS', values: CANDIDATE_VERDICTS },
  { name: 'QQ_COMMAND_STATES', values: QQ_COMMAND_STATES },
];

test('全仓守门：server/src 不再有第二份 task/dev/verdict/qq 词表副本', () => {
  const duplicates: string[] = [];
  for (const file of listServerSources(path.join(REPO_ROOT, 'server/src'))) {
    const source = readFileSync(file, 'utf8');
    const rel = path.relative(REPO_ROOT, file);
    const scan = (pattern: RegExp, bodyOf: (match: RegExpMatchArray) => string | null): void => {
      for (const match of source.matchAll(pattern)) {
        const body = bodyOf(match);
        if (body === null) continue;
        const items = literalItems(body);
        if (!items || items.length < 2) continue;
        const set = new Set(items);
        for (const vocabulary of VOCABULARIES) {
          if (vocabulary.values.length !== set.size) continue;
          if (!vocabulary.values.every((value) => set.has(value))) continue;
          const line = source.slice(0, match.index ?? 0).split('\n').length;
          duplicates.push(`${rel}:${line} 复制了 ${vocabulary.name}（${items.join(', ')}）`);
        }
      }
    };
    scan(/\[([^[\]]*)\]/g, (match) => match[1] ?? null);
    scan(/'[a-z_]+'(?:\s*\|\s*'[a-z_]+')+/g, (match) => match[0]);
  }
  // No allowlist inside the scanned tree: `matcher.ts` used to be the one
  // exception and now derives `Verdict` from `CANDIDATE_VERDICTS`.
  assert.deepEqual(
    duplicates,
    [],
    `以下位置自带了一份 taxonomy 词表，应改为从 shared/taxonomy.ts 派生：\n${duplicates.join('\n')}`,
  );
});

test('全仓守门：S8b 收敛的五个读取方都从 taxonomy 派生', () => {
  const derived = [
    'server/src/services/dev/jobs.ts',
    'server/src/services/dev/notify.ts',
    'server/src/services/watchdog/rules.ts',
    'server/src/services/watchdog/tick.ts',
    'server/src/services/archive.ts',
  ];
  for (const rel of derived) {
    const source = readFileSync(path.join(REPO_ROOT, rel), 'utf8');
    assert.match(source, /shared\/taxonomy\.ts/, `${rel} 必须从 taxonomy 取值`);
  }
});
