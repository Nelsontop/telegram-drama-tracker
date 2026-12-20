/**
 * 媒体车道：download 与 merge 各用一条独立车道（2026-12-20 拆分）。
 *
 * 背景：旧设计只有一条共享单飞车道，download 占用时 merge 返回 busy 并请求
 * 挡住后续 download claim；实际一段 8.4GB 合并因此排队 22 分钟等下载任务
 * 释放车道。现在两条车道互不影响，可以同时各跑一个：
 *  - download 车道：同一时刻最多一个下载认领/处理；
 *  - merge 车道：同一时刻最多一个合并作业；
 *  - 同一车道内仍互斥，一条车道被占不影响另一条。
 *
 * 进程内状态（无持久化）：`downloadBusy` / `mergeBusy` 为 true 表示该车道
 * 被占用。所有读写都是同步的：单线程事件循环内不存在 await 间隙，因此不需要
 * 锁。进程重启后状态自然清空（没有持久化需求）。
 */

export type MediaLane = 'download' | 'merge';

let downloadBusy = false;
let mergeBusy = false;

function isLaneBusy(lane: MediaLane): boolean {
  return lane === 'download' ? downloadBusy : mergeBusy;
}

function setLaneBusy(lane: MediaLane, busy: boolean): void {
  if (lane === 'download') downloadBusy = busy;
  else mergeBusy = busy;
}

/**
 * 尝试占用指定车道。只检查并占用该车道自己：另一条车道是否被占不影响
 * 结果；同一车道已被占用时返回 false。
 */
export function tryAcquireMediaLane(lane: MediaLane): boolean {
  if (isLaneBusy(lane)) return false;
  setLaneBusy(lane, true);
  return true;
}

/** 释放指定车道（幂等）。只清自己的占用，不影响另一条车道。 */
export function releaseMediaLane(lane: MediaLane): void {
  setLaneBusy(lane, false);
}

/** 当前两条车道的占用快照（测试/诊断只读视图），true = 该车道被占用。 */
export function mediaLaneState(): { download: boolean; merge: boolean } {
  return { download: downloadBusy, merge: mergeBusy };
}

/** 测试 seam：清空两条车道，避免用例之间互相污染。 */
export function resetMediaLaneForTests(): void {
  downloadBusy = false;
  mergeBusy = false;
}
