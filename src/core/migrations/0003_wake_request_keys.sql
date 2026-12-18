
  -- T3 MCP clientRequestId of this wake-up: the same key on every retry, across restarts.
  ALTER TABLE deliveries ADD COLUMN request_key TEXT;
  -- Receipt namespace (the OAuth credential) of the latest write attempt. T3 deduplicates a
  -- clientRequestId only within one namespace, so a replay is safe only under the same one.
  ALTER TABLE deliveries ADD COLUMN request_namespace TEXT;
  -- 1 while a write may have reached T3 without a confirmed result.
  ALTER TABLE deliveries ADD COLUMN unconfirmed INTEGER NOT NULL DEFAULT 0;
  UPDATE deliveries SET request_key = 'manual:' || id WHERE request_key IS NULL;
  UPDATE deliveries SET unconfirmed = 1 WHERE state = 'dispatching';
  