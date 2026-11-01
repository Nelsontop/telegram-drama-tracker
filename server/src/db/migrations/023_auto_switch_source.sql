-- Automatic primary-source switch (docs/implementation/auto-switch-source-plan.md).
--
-- When the bound source lags behind what has aired (or stops growing), the
-- scheduler probes the other configured sources and *fixes* the subscription to
-- the one that is furthest ahead. These columns are the per-subscription
-- bookkeeping of that loop; existing rows take the defaults (never probed).
--
-- auto_switch_probe_at   last probe (ISO); the cooldown is measured from here
-- auto_switch_seen_max   highest episode the current source was ever seen at
--                        (monotonic, used to detect a stalled source)
-- auto_switch_at         last successful switch (ISO), kept as history
-- auto_switch_count      number of successful switches (kept as history)
ALTER TABLE subscriptions ADD COLUMN auto_switch_probe_at TEXT;
ALTER TABLE subscriptions ADD COLUMN auto_switch_seen_max INTEGER NOT NULL DEFAULT 0;
ALTER TABLE subscriptions ADD COLUMN auto_switch_at TEXT;
ALTER TABLE subscriptions ADD COLUMN auto_switch_count INTEGER NOT NULL DEFAULT 0;
