
  -- 1 when a launch for this session may have created a T3 thread Manual could not identify:
  -- its notes are kept, but no further launch is made for it until `manual recover`.
  ALTER TABLE sessions ADD COLUMN launch_blocked INTEGER NOT NULL DEFAULT 0;
  -- T3 target of the latest write attempt (project id for a launch, thread id for a send):
  -- a replay of the same clientRequestId never goes anywhere else.
  ALTER TABLE deliveries ADD COLUMN request_target TEXT;
  UPDATE sessions SET launch_blocked = 1
   WHERE thread_id IS NULL
     AND EXISTS (SELECT 1 FROM deliveries d WHERE d.session_id = sessions.id AND d.state = 'failed'
                 AND (d.reason = 'delivery_unconfirmed' OR d.unconfirmed = 1));
  