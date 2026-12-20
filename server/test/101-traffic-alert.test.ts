/**
 * 当日代理流量告警（`traffic-alert` worker）。
 *
 * 覆盖：
 *  - quota.log 解析：当天负 delta 累加、跨天行不计、正值/`n/a` 忽略、
 *    `remain`/`source` 取当天最后一行、乱序/缺字段/多余空格/坏行不抛；
 *  - 阈值：49.99 不告警、50.00 告警一次、同日第二次不再告警（dedupe 行存在）；
 *  - 文件缺失 → `available:false`、静默、不抛；
 *  - 5 分钟进程内节流（同一 now 第二次不重复检查）；
 *  - 文案只含数字（不含日志路径 / token），标题与阈值可配置。
 *
 * Run: node --test server/test/101-traffic-alert.test.ts
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { run } from '../src/db/index.ts';
import type { AlertInput } from '../src/services/alerts.ts';
import {
  parseQuotaLog,
  readDailyProxyUsage,
  trafficQuotaLogPath,
  type DailyProxyUsage,
} from '../src/services/traffic-usage.ts';
import { createTestApp } from '../src/testing/harness.ts';
import {
  buildTrafficAlertContent,
  buildTrafficAlertTitle,
  resetTrafficAlertThrottleForTests,
  runTrafficAlertTick,
  TRAFFIC_ALERT_DEFAULT_GB,
  TRAFFIC_ALERT_THROTTLE_MS,
  trafficAlertDedupeKey,
  trafficAlertThresholdGb,
  type TrafficAlertDeps,
} from '../src/workers/traffic-alert-worker.ts';

const DAY = '2026-12-05';
/** 本地（+08:00）23:30，离日界足够远，跨天行不会误入。 */
const NOW = new Date('2026-12-05T23:30:00+08:00');

const SAMPLE_LOG = [
  '2026-12-04T23:04:59+08:00  remain=492.00GB  delta_remain=-9.99GB  reset=27d  source=203.0.113.10',
  '2026-12-05T15:04:53+08:00  remain=486.71GB  delta_remain=-3.16GB  reset=27d  source=203.0.113.10  nas_rx=11067.7MiB  nas_tx=660.6MiB',
  '2026-12-05T16:04:57+08:00  remain=479.81GB  delta_remain=-6.90GB  reset=27d  source=203.0.113.10  nas_rx=87156.6MiB  nas_tx=1497.1MiB',
  '2026-12-05T17:05:02+08:00  remain=470.20GB  delta_remain=n/a  reset=27d  source=203.0.113.10',
  '2026-12-05T18:04:11+08:00  remain=720.10GB  delta_remain=249.90GB  reset=27d  source=203.0.113.10',
  '2026-12-05T19:04:19+08:00  remain=719.60GB  delta_remain=n/a  reset=27d  source=203.0.113.10',
  '2026-12-06T00:04:27+08:00  remain=719.00GB  delta_remain=-0.60GB  reset=27d  source=203.0.113.10',
].join('\n');

/** `readUsage` 注入：固定返回一份用量，避免测试碰真实日志。 */
function usageOf(usedGb: number, remainingGb: number | null = 448.2): DailyProxyUsage {
  return { available: true, dateKey: DAY, usedGb, remainingGb, source: '203.0.113.10', samples: 3 };
}

interface Capture {
  deps: TrafficAlertDeps;
  queued: AlertInput[];
}

/** 注入 now + 用量 + 告警队列，DB 去重由 `hasAlertToday` 决定。 */
function makeCapture(usedGb: number, hasAlertToday: () => boolean = () => false): Capture {
  const queued: AlertInput[] = [];
  return {
    queued,
    deps: {
      now: NOW,
      thresholdGb: 50,
      readUsage: async () => usageOf(usedGb),
      hasAlertToday,
      enqueueAlert: async (input) => {
        queued.push(input);
        return { queued: true, id: queued.length };
      },
    },
  };
}

/* ------------------------------------------------------------ 解析 */

test('解析：当天负 delta 累加、跨天不计、正值/n/a 忽略、remain 取当天最后一行', () => {
  const day = parseQuotaLog(SAMPLE_LOG, { now: NOW, dateKey: DAY });
  assert.equal(day.dateKey, DAY);
  assert.equal(day.usedGb, 10.06, JSON.stringify(day));
  assert.equal(day.remainingGb, 719.6);
  assert.equal(day.source, '203.0.113.10');
  assert.equal(day.samples, 5);

  // 前一天 / 后一天各自独立，且不受 12-05 的 10.06 影响。
  const previous = parseQuotaLog(SAMPLE_LOG, { now: NOW, dateKey: '2026-12-04' });
  assert.equal(previous.usedGb, 9.99);
  assert.equal(previous.samples, 1);
  const next = parseQuotaLog(SAMPLE_LOG, { now: NOW, dateKey: '2026-12-06' });
  assert.equal(next.usedGb, 0.6);
  assert.equal(next.remainingGb, 719);
  assert.equal(next.samples, 1);

  // 默认 dateKey 来自 now 的本地日（+08:00 日界）。
  assert.equal(parseQuotaLog(SAMPLE_LOG, { now: NOW }).dateKey, DAY);
});

test('解析：字段乱序/缺失/多余空格/坏行都跳过该字段，不抛', () => {
  const text = [
    '',
    '   ',
    'this is not a quota line',
    'not-a-date  remain=1GB  delta_remain=-1GB',
    '  2026-12-05T20:00:00+08:00    source=1.2.3.4   nas_tx=1MiB   delta_remain=-1.25GB   remain=718.35GB   extra=whatever  ',
    '2026-12-05T21:00:00+08:00  delta_remain=oops  remain=718.00GB',
    '2026-12-05T22:00:00+08:00  delta_remain=-2.5TiB',
    '2026-12-05T22:30:00+08:00  remain=4.5X  delta_remain=n/a',
  ].join('\n');

  const day = parseQuotaLog(text, { now: NOW, dateKey: DAY });
  // -1.25GB 与 -2.5TiB（单位换算 2560GB）；坏 delta / 坏 remain 只丢字段。
  assert.equal(day.usedGb, 2561.25);
  assert.equal(day.remainingGb, 718);
  assert.equal(day.source, '1.2.3.4');
  assert.equal(day.samples, 4);
});

/* ------------------------------------------------------------ 读取 */

test('读取：文件缺失 → available:false、usedGb 0、不抛', async () => {
  const missing = await readDailyProxyUsage({
    path: '/tmp/definitely-missing-quota-log/traffic-quota.log',
    now: NOW,
  });
  assert.equal(missing.available, false);
  assert.equal(missing.usedGb, 0);
  assert.equal(missing.remainingGb, null);
  assert.equal(missing.samples, 0);
  assert.equal(missing.dateKey, DAY);

  const throwing = await readDailyProxyUsage({
    now: NOW,
    path: '/srv/drama-tracker/quota.log',
    readFile: () => {
      throw new Error('EACCES');
    },
  });
  assert.equal(throwing.available, false);
  assert.equal(throwing.usedGb, 0);
});

test('读取：未配置 TRAFFIC_QUOTA_LOG 且未给 path → available:false，不读文件', async () => {
  const original = process.env.TRAFFIC_QUOTA_LOG;
  try {
    delete process.env.TRAFFIC_QUOTA_LOG;
    assert.equal(trafficQuotaLogPath(), '');

    const unconfigured = await readDailyProxyUsage({ now: NOW, dateKey: DAY });
    assert.equal(unconfigured.available, false);
    assert.equal(unconfigured.usedGb, 0);
    assert.equal(unconfigured.remainingGb, null);
    assert.equal(unconfigured.samples, 0);
    assert.equal(unconfigured.dateKey, DAY);

    // 即使注入了 readFile，未配置路径时也不得尝试读取。
    let reads = 0;
    const withReader = await readDailyProxyUsage({
      now: NOW,
      readFile: () => {
        reads += 1;
        return SAMPLE_LOG;
      },
    });
    assert.equal(withReader.available, false);
    assert.equal(reads, 0, '未配置路径时不得读取文件');
  } finally {
    if (original === undefined) delete process.env.TRAFFIC_QUOTA_LOG;
    else process.env.TRAFFIC_QUOTA_LOG = original;
  }
});

test('读取：可注入 readFile，显式传 path 时正常返回当天用量', async () => {
  const usage = await readDailyProxyUsage({
    now: NOW,
    path: '/srv/drama-tracker/quota.log',
    readFile: () => SAMPLE_LOG,
  });
  assert.equal(usage.available, true);
  assert.equal(usage.usedGb, 10.06);
  assert.equal(usage.remainingGb, 719.6);
  assert.equal(usage.samples, 5);
});

/* ------------------------------------------------------------ 阈值/去重 */

test('阈值 49.99 → 不告警；50.00 → 告警一次；同日再调 → 不再告警', async () => {
  resetTrafficAlertThrottleForTests();

  const below = makeCapture(49.99);
  const belowResult = await runTrafficAlertTick(below.deps);
  assert.equal(belowResult.checked, true);
  assert.equal(belowResult.alerted, false);
  assert.equal(belowResult.reason, 'below_threshold');
  assert.equal(below.queued.length, 0);

  // 越过 5 分钟节流后再检查一次；同日随后再调一次不得重复推送。
  const AT = new Date(NOW.getTime() + TRAFFIC_ALERT_THROTTLE_MS);
  let alertedToday = false;
  const atThreshold = makeCapture(50);
  const firstDeps: TrafficAlertDeps = {
    ...atThreshold.deps,
    now: AT,
    enqueueAlert: async (input) => {
      alertedToday = true;
      atThreshold.queued.push(input);
      return { queued: true, id: 1 };
    },
    hasAlertToday: () => alertedToday,
  };
  const first = await runTrafficAlertTick(firstDeps);
  assert.equal(first.alerted, true);
  assert.equal(first.reason, 'alerted');
  assert.equal(atThreshold.queued.length, 1);
  assert.equal(atThreshold.queued[0]?.dedupeKey, trafficAlertDedupeKey(DAY));
  assert.equal(atThreshold.queued[0]?.eventType, 'traffic.daily');
  assert.equal(atThreshold.queued[0]?.level, 'P0');

  const secondDeps: TrafficAlertDeps = {
    ...atThreshold.deps,
    now: new Date(AT.getTime() + 10 * 60_000),
    enqueueAlert: async (input) => {
      atThreshold.queued.push(input);
      return { queued: true, id: 2 };
    },
    hasAlertToday: () => alertedToday,
  };
  const second = await runTrafficAlertTick(secondDeps);
  assert.equal(second.alerted, false);
  assert.equal(second.reason, 'already_alerted');
  assert.equal(atThreshold.queued.length, 1, '同一天只能推一次');
});

test('dedupe 行已存在（任意 state）→ 不再告警，真实 SELECT 生效', async () => {
  resetTrafficAlertThrottleForTests();
  const t = await createTestApp({ initialized: true });
  try {
    run(
      `INSERT INTO alert_messages
         (level, event_type, dedupe_key, title, content, state, attempts,
          last_error, next_attempt_at, created_at, updated_at, sent_at)
       VALUES ('P0', 'traffic.daily', ?, '今日代理流量超过 50GB', '占位文案', 'sent', 1,
               NULL, NULL, ?, ?, ?)`,
      trafficAlertDedupeKey(DAY),
      NOW.toISOString(),
      NOW.toISOString(),
      NOW.toISOString(),
    );

    const queued: AlertInput[] = [];
    const result = await runTrafficAlertTick({
      now: NOW,
      thresholdGb: 50,
      readUsage: async () => usageOf(52.3),
      enqueueAlert: async (input) => {
        queued.push(input);
        return { queued: true, id: 99 };
      },
      // 不注入 hasAlertToday：走默认实现，读 `alert_messages.dedupe_key`。
    });
    assert.equal(result.alerted, false);
    assert.equal(result.reason, 'already_alerted');
    assert.equal(queued.length, 0, '已有 dedupe 行时不得再入队');
  } finally {
    await t.close();
  }
});

test('无 dedupe 行 → 通过 enqueueAlert 入队一次（默认 hasAlertToday）', async () => {
  resetTrafficAlertThrottleForTests();
  const t = await createTestApp({ initialized: true });
  try {
    const queued: AlertInput[] = [];
    const result = await runTrafficAlertTick({
      now: NOW,
      thresholdGb: 50,
      readUsage: async () => usageOf(52.3),
      enqueueAlert: async (input) => {
        queued.push(input);
        return { queued: true, id: 7 };
      },
    });
    assert.equal(result.alerted, true);
    assert.equal(result.reason, 'alerted');
    assert.equal(queued.length, 1);
    const input = queued[0];
    assert.ok(input);
    assert.equal(input.level, 'P0');
    assert.equal(input.eventType, 'traffic.daily');
    assert.equal(input.dedupeKey, 'traffic.daily.2026-12-05');
    assert.equal(input.title, '今日代理流量超过 50GB');
    assert.equal(input.content, '今日代理流量已用 52.30GB（阈值 50GB），机场剩余 448.20GB。');
  } finally {
    await t.close();
  }
});

test('文件不可用 → 静默返回，不告警、不抛', async () => {
  resetTrafficAlertThrottleForTests();
  const queued: AlertInput[] = [];
  const result = await runTrafficAlertTick({
    now: NOW,
    logPath: '/tmp/definitely-missing-quota-log/quota.log',
    enqueueAlert: async (input) => {
      queued.push(input);
      return { queued: true };
    },
  });
  assert.equal(result.checked, true);
  assert.equal(result.available, false);
  assert.equal(result.alerted, false);
  assert.equal(result.usedGb, 0);
  assert.equal(result.reason, 'no_data');
  assert.equal(queued.length, 0);
});

test('5 分钟节流：同一 now 第二次不重复检查，超过 5 分钟才再查', async () => {
  resetTrafficAlertThrottleForTests();
  let reads = 0;
  const deps: TrafficAlertDeps = {
    now: NOW,
    thresholdGb: 50,
    readUsage: async () => {
      reads += 1;
      return usageOf(10);
    },
    hasAlertToday: () => false,
    enqueueAlert: async () => ({ queued: false }),
  };

  const first = await runTrafficAlertTick(deps);
  assert.equal(first.checked, true);
  const second = await runTrafficAlertTick({ ...deps, now: new Date(NOW.getTime()) });
  assert.equal(second.checked, false);
  assert.equal(second.reason, 'throttled');
  assert.equal(reads, 1, '节流窗口内不得重复读取日志');

  const third = await runTrafficAlertTick({
    ...deps,
    now: new Date(NOW.getTime() + TRAFFIC_ALERT_THROTTLE_MS),
  });
  assert.equal(third.checked, true);
  assert.equal(reads, 2);
});

/* ------------------------------------------------------------ 文案/阈值配置 */

test('文案只含数字：不含日志路径、token、source IP', () => {
  const title = buildTrafficAlertTitle(50);
  const content = buildTrafficAlertContent(
    { usedGb: 52.3, remainingGb: 448.2 },
    50,
  );
  assert.equal(title, '今日代理流量超过 50GB');
  assert.equal(content, '今日代理流量已用 52.30GB（阈值 50GB），机场剩余 448.20GB。');
  const text = `${title}\n${content}`;
  for (const forbidden of ['quota.log', 'token', 'sk-', '203.0.113.10']) {
    assert.equal(text.includes(forbidden), false, `文案不得包含 ${forbidden}`);
  }
  // 剩余不可知时不编造数字。
  assert.equal(
    buildTrafficAlertContent({ usedGb: 60, remainingGb: null }, 50),
    '今日代理流量已用 60.00GB（阈值 50GB）。',
  );
});

test('阈值可由 TRAFFIC_ALERT_GB 调整，非法值回落 50', () => {
  const original = process.env.TRAFFIC_ALERT_GB;
  try {
    process.env.TRAFFIC_ALERT_GB = '30';
    assert.equal(trafficAlertThresholdGb(), 30);
    assert.equal(buildTrafficAlertTitle(trafficAlertThresholdGb()), '今日代理流量超过 30GB');

    for (const invalid of ['abc', '', '0', '-5']) {
      process.env.TRAFFIC_ALERT_GB = invalid;
      assert.equal(trafficAlertThresholdGb(), TRAFFIC_ALERT_DEFAULT_GB, `非法值 ${invalid}`);
    }

    delete process.env.TRAFFIC_ALERT_GB;
    assert.equal(trafficAlertThresholdGb(), 50);
  } finally {
    if (original === undefined) delete process.env.TRAFFIC_ALERT_GB;
    else process.env.TRAFFIC_ALERT_GB = original;
  }
});
