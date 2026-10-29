-- First-creation automatic initial catch-up (docs/implementation/initial-catchup-plan.md).
--
-- New subscriptions sweep up to `INITIAL_CATCHUP_PAGES` (default 100) pages of
-- older history before creating any download task. Existing cursor rows keep 0:
-- the sweep is never retroactive.
ALTER TABLE subscription_cursors
  ADD COLUMN initial_catchup_remaining INTEGER NOT NULL DEFAULT 0;
