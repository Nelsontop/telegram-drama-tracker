/**
 * 媒体车道（docs/implementation/media-lane-plan.md §2）。
 *
 * 2026-11-12《后会友期》期下 seg1 下载与期上 7.15 GB 合并同时开始（入队与
 * 认领相差 12ms），下载流读取 65s 无响应。H2 让这类超时可重试；本模块消除
 * 争用本身：同一时刻只允许一条重媒体作业，要么在下载，要么在合并/校验。
 *
 * 进程内单飞状态（无持久化）：
 *  - `owner` 是当前占用重媒体车道的 lane，`null` = 空闲；
 *  - `mergeRequested` 是 merge 的进场请求：合并有活但抢不到车道时置位，
 *    挡住之后的 download claim；合并成功进场或本 tick 无活时撤销。
 *
 * 所有读写都是同步的：单线程事件循环内不存在 await 间隙，因此不需要锁。
 * 进程重启后状态自然清空（没有持久化需求）。
 */

export type MediaLane = 'download' | 'merge';

let owner: MediaLane | null = null;
let mergeRequested = false;

/**
 * 尝试占用车道。download 需要车道空闲且没有待进场的 merge；merge 只需要
 * 车道空闲，成功后撤销自己的进场请求（它已经进场了）。
 */
export function tryAcquireMediaLane(lane: MediaLane): boolean {
  if (owner !== null) return false;
  if (lane === 'download' && mergeRequested) return false;
  owner = lane;
  if (lane === 'merge') mergeRequested = false;
  return true;
}

/**
 * 释放车道。只有 lane 与当前 owner 一致才清空：重复 release 或对面 lane
 * 的 release 都不能把别人的占用清掉。
 */
export function releaseMediaLane(lane: MediaLane): void {
  if (owner !== lane) return;
  owner = null;
}

/** merge 有活但抢不到车道：挡住新的 download claim，下一个 tick 再试。 */
export function requestMergeLane(): void {
  mergeRequested = true;
}

/** 本 tick 没有待合并工作时撤销请求，避免下载永久饥饿。 */
export function clearMergeRequest(): void {
  mergeRequested = false;
}

/** 当前车道快照（测试/诊断只读视图）。 */
export function mediaLaneState(): { owner: MediaLane | null; mergeRequested: boolean } {
  return { owner, mergeRequested };
}

/** 测试 seam：清空车道与请求，避免用例之间互相污染。 */
export function resetMediaLaneForTests(): void {
  owner = null;
  mergeRequested = false;
}
