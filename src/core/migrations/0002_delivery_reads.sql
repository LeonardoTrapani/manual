
  -- Set when the agent reads the session's notes while this delivery is in flight.
  ALTER TABLE deliveries ADD COLUMN consumed_at INTEGER;
  -- Host thread state observed right before the send (evidence for crash reconciliation).
  ALTER TABLE deliveries ADD COLUMN fingerprint TEXT;
  -- One session per host thread: wake-ups for a thread are never split.
  CREATE UNIQUE INDEX sessions_thread ON sessions(thread_id) WHERE thread_id IS NOT NULL;
  