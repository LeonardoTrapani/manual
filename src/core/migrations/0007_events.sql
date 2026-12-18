
  -- Durable event log, webhook subscriptions, delivery queue and verification cache (docs/EVENTS.md).
  CREATE TABLE events (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    id TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL CHECK (name IN ('device.paired', 'annotation.created', 'document.updated')),
    session_id TEXT,
    document_id TEXT,
    data_json TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX events_created ON events(created_at);
  CREATE INDEX events_name_seq ON events(name, seq);

  CREATE TABLE event_state (
    one INTEGER PRIMARY KEY CHECK (one = 1),
    pruned_through_seq INTEGER NOT NULL DEFAULT 0
  );
  INSERT OR IGNORE INTO event_state (one, pruned_through_seq) VALUES (1, 0);

  CREATE TABLE event_subscriptions (
    id TEXT PRIMARY KEY,
    principal_id TEXT NOT NULL,
    name TEXT NOT NULL CHECK (name IN ('device.paired', 'annotation.created', 'document.updated')),
    arguments_json TEXT NOT NULL,
    callback_url TEXT NOT NULL,
    secret TEXT NOT NULL,
    previous_secret TEXT,
    previous_secret_until INTEGER,
    expires_at INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX event_subscriptions_principal ON event_subscriptions(principal_id);
  CREATE INDEX event_subscriptions_name ON event_subscriptions(name);
  CREATE INDEX event_subscriptions_expires ON event_subscriptions(expires_at) WHERE expires_at IS NOT NULL;

  CREATE TABLE event_deliveries (
    subscription_id TEXT NOT NULL REFERENCES event_subscriptions(id) ON DELETE CASCADE,
    event_seq INTEGER NOT NULL,
    event_id TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('pending', 'delivering', 'delivered', 'failed')),
    attempts INTEGER NOT NULL DEFAULT 0,
    next_attempt_at INTEGER NOT NULL,
    last_status INTEGER,
    last_error TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (subscription_id, event_seq)
  );
  CREATE INDEX event_deliveries_due ON event_deliveries(state, next_attempt_at);

  CREATE TABLE event_verifications (
    principal_id TEXT NOT NULL,
    callback_url TEXT NOT NULL,
    verified_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    PRIMARY KEY (principal_id, callback_url)
  );
  