-- One Manual workspace (Space Durable Object) per Google sign-up. Better Auth's own tables are
-- created by its deploy-time migration; this one is Manual's. Operator-created spaces never get a
-- row here, so the sign-up cap counts Google sign-ups only.
CREATE TABLE IF NOT EXISTS user_spaces (
  user_id TEXT PRIMARY KEY,
  space_id TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL
);
