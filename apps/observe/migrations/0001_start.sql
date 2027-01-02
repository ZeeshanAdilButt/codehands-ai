-- Times are milliseconds since 1970. Every table is read by project first.
CREATE TABLE projects (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, sample INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL
);

CREATE TABLE api_keys (
  id TEXT PRIMARY KEY, project_id TEXT NOT NULL, name TEXT NOT NULL, hash TEXT NOT NULL, scopes TEXT NOT NULL,
  created_by TEXT NOT NULL, created_at INTEGER NOT NULL, last_used_at INTEGER, revoked_at INTEGER
);
CREATE INDEX api_keys_project ON api_keys (project_id);

-- One step of an agent run, as the other product sent it.
CREATE TABLE spans (
  project_id TEXT NOT NULL, id TEXT NOT NULL, trace_id TEXT NOT NULL, parent_id TEXT,
  name TEXT NOT NULL, kind TEXT NOT NULL, status TEXT NOT NULL, started_at INTEGER NOT NULL, ended_at INTEGER,
  provider TEXT, model TEXT, tokens_in INTEGER, tokens_out INTEGER, cost_usd REAL,
  error TEXT, input TEXT, output TEXT, metadata TEXT, user_id TEXT, session_id TEXT,
  PRIMARY KEY (project_id, trace_id, id)
) WITHOUT ROWID;
CREATE INDEX spans_user ON spans (project_id, user_id) WHERE user_id IS NOT NULL;

-- One agent run, worked out from its spans each time some arrive, so that lists and totals never read the spans.
CREATE TABLE traces (
  project_id TEXT NOT NULL, id TEXT NOT NULL, name TEXT NOT NULL, status TEXT NOT NULL,
  started_at INTEGER NOT NULL, ended_at INTEGER, latency_ms INTEGER,
  steps INTEGER NOT NULL, failed_steps INTEGER NOT NULL, tokens_in INTEGER NOT NULL, tokens_out INTEGER NOT NULL, cost_usd REAL NOT NULL,
  error TEXT, preview TEXT, user_id TEXT, session_id TEXT, updated_at INTEGER NOT NULL,
  flagged_at INTEGER, flagged_by TEXT,
  PRIMARY KEY (project_id, id)
);
CREATE INDEX traces_time ON traces (project_id, started_at DESC, id DESC);
CREATE INDEX traces_flagged ON traces (project_id, started_at DESC) WHERE flagged_at IS NOT NULL;
CREATE INDEX traces_old ON traces (started_at);
