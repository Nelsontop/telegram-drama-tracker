-- task-14: separate retry accounting from the historical `attempts` counter.
--
-- The real incident: a 2.85GB Telegram Web download stalled six times (15s read
-- idle), the app was restarted during the 7th attempt (40% written), and crash
-- recovery compared `attempts=7` against `max_attempts=3` and failed the task.
--
-- `attempts` stays the total claim counter (UI/audit, task_attempts.attempt_no),
-- while these counters drive the three independent retry policies:
--  - network_retries: transient network/stream failures (default limit 50);
--  - recovery_retries: lease expiry / process restart (default limit 10);
--  - hard_failures: verification/media/conflict/unknown failures (limit =
--    max_attempts).
-- Existing rows default to 0, so historical data keeps working.
ALTER TABLE download_tasks ADD COLUMN network_retries INTEGER NOT NULL DEFAULT 0;
ALTER TABLE download_tasks ADD COLUMN recovery_retries INTEGER NOT NULL DEFAULT 0;
ALTER TABLE download_tasks ADD COLUMN hard_failures INTEGER NOT NULL DEFAULT 0;
