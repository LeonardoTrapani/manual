
  -- The connector of a Manual Cloud space: the one authority that wakes threads for it. Its
  -- credential opens the connector routes only, so it is not in the credentials table.
  CREATE TABLE connectors (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    token_hash TEXT NOT NULL UNIQUE,
    created_at INTEGER NOT NULL,
    last_used_at INTEGER,
    revoked_at INTEGER,
    -- The installation that claimed the credential, for good.
    installation TEXT,
    -- Replaced at every start of the installation: a copy or an old backup of it is found out.
    fence TEXT,
    one INTEGER NOT NULL DEFAULT 1 CHECK (one = 1)
  );
  CREATE UNIQUE INDEX connectors_active ON connectors(one) WHERE revoked_at IS NULL;
  -- The installation that was allowed to write to a host for this session: its thread, if any, is
  -- known to that installation alone.
  ALTER TABLE sessions ADD COLUMN wake_owner TEXT;
  ALTER TABLE sessions ADD COLUMN wake_linked INTEGER NOT NULL DEFAULT 0;
  -- MCP sessions, only of the clients that asked for events (docs/EVENTS.md).
  CREATE TABLE mcp_sessions (
    id TEXT PRIMARY KEY,
    agent_id TEXT NOT NULL,
    subscribed INTEGER NOT NULL DEFAULT 0,
    last_used_at INTEGER NOT NULL
  );
  CREATE INDEX mcp_sessions_agent ON mcp_sessions(agent_id, last_used_at);
  