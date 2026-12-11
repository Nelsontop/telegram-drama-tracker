/**
 * 运行期 Telegram 会话自愈 worker。
 *
 * 注册成独立槽位（`everyMs: 15_000`）而不是挂在 scheduler 里：会话掉的窗口里
 * 调度自身每 2 分钟就以 `adapter_offline` 跳过全部订阅，把自愈塞进去等于让
 * 被跳过的那条路径负责拉起自己。
 *
 * 15 秒只是「退避到点后最多晚 15 秒尝试」的上界：真正的节流在
 * `telegramRecoveryTick` 的退避（1/2/5/10/15 分钟，硬失败 30 分钟），槽位的
 * `inFlight` 再保证同一拍不会叠加。
 */

import { telegramRecoveryTick } from '../services/telegram-recovery.ts';
import { registerTickHandler } from './registry.ts';

registerTickHandler('telegram-recovery', telegramRecoveryTick, { everyMs: 15_000 });
