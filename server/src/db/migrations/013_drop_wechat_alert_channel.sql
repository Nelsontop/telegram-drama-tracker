-- Alerts now go through QQ official-bot active messages (ADR 0005, supersedes
-- 0003). The MagicPush token table is no longer used and must not be backed up.
DROP TABLE IF EXISTS alert_credentials;

-- Rows parked by the removed WeChat session-expiry path have no equivalent in
-- the QQ channel; make them retryable instead of leaving them unreachable.
UPDATE alert_messages
   SET state = 'pending', next_attempt_at = NULL
 WHERE state = 'needs_activation';
