PRAGMA foreign_keys=ON;

CREATE TABLE IF NOT EXISTS platforms (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, integration TEXT NOT NULL DEFAULT 'B',
  verified INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS users (id INTEGER PRIMARY KEY CHECK (id=1), profile TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS user_style_profiles (id INTEGER PRIMARY KEY CHECK (id=1), preferences TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS contacts (
  id TEXT PRIMARY KEY, platform TEXT NOT NULL REFERENCES platforms(id), account TEXT NOT NULL,
  name TEXT NOT NULL, note TEXT NOT NULL, stage TEXT NOT NULL, created TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 0
);
CREATE UNIQUE INDEX IF NOT EXISTS contacts_account ON contacts(platform, account) WHERE account <> '';
CREATE TABLE IF NOT EXISTS conversations (
  id TEXT PRIMARY KEY, contact_id TEXT NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
  created TEXT NOT NULL, closed TEXT, UNIQUE(contact_id, id)
);
CREATE UNIQUE INDEX IF NOT EXISTS one_open_conversation ON conversations(contact_id) WHERE closed IS NULL;
CREATE TABLE IF NOT EXISTS messages (
  seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, contact_id TEXT NOT NULL,
  conversation_id TEXT NOT NULL, role TEXT NOT NULL CHECK (role IN ('self','peer','unknown')),
  body TEXT NOT NULL, created TEXT NOT NULL, source TEXT NOT NULL, UNIQUE(contact_id,id), UNIQUE(conversation_id,id),
  FOREIGN KEY(contact_id,conversation_id) REFERENCES conversations(contact_id,id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS messages_contact ON messages(contact_id,seq);
CREATE TABLE IF NOT EXISTS model_runs (
  id TEXT PRIMARY KEY, contact_id TEXT NOT NULL, conversation_id TEXT NOT NULL,
  model TEXT NOT NULL, stage TEXT NOT NULL, prompt_version TEXT NOT NULL,
  requests INTEGER NOT NULL, tokens INTEGER NOT NULL, content TEXT NOT NULL, created TEXT NOT NULL,
  FOREIGN KEY(contact_id,conversation_id) REFERENCES conversations(contact_id,id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS contact_memories (
  id TEXT PRIMARY KEY, contact_id TEXT NOT NULL, source_id TEXT NOT NULL,
  label TEXT NOT NULL, value TEXT NOT NULL, quote TEXT NOT NULL, confidence REAL NOT NULL,
  status TEXT NOT NULL, created TEXT NOT NULL, run_id TEXT REFERENCES model_runs(id) ON DELETE SET NULL,
  FOREIGN KEY(contact_id,source_id) REFERENCES messages(contact_id,id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS contact_memories_contact ON contact_memories(contact_id,label);
CREATE TABLE IF NOT EXISTS memory_events (
  memory_id TEXT PRIMARY KEY REFERENCES contact_memories(id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS topics (
  id TEXT PRIMARY KEY, contact_id TEXT NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
  run_id TEXT NOT NULL REFERENCES model_runs(id) ON DELETE CASCADE, name TEXT NOT NULL,
  UNIQUE(run_id,name)
);
CREATE TABLE IF NOT EXISTS relationship_states (
  id TEXT PRIMARY KEY, contact_id TEXT NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
  stage TEXT NOT NULL, created TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS conversation_summaries (
  conversation_id TEXT PRIMARY KEY REFERENCES conversations(id) ON DELETE CASCADE,
  run_id TEXT NOT NULL REFERENCES model_runs(id) ON DELETE CASCADE, summary TEXT NOT NULL, created TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS reply_candidates (
  id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES model_runs(id) ON DELETE CASCADE,
  tone TEXT NOT NULL, body TEXT NOT NULL, scores TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS reply_feedback (
  candidate_id TEXT PRIMARY KEY REFERENCES reply_candidates(id) ON DELETE CASCADE,
  edited TEXT NOT NULL, rating TEXT NOT NULL, reason TEXT NOT NULL, adopted INTEGER NOT NULL, created TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS knowledge_sources (id TEXT PRIMARY KEY, authors TEXT NOT NULL, publication TEXT NOT NULL, url TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS psychology_knowledge (
  id TEXT PRIMARY KEY, source_id TEXT NOT NULL REFERENCES knowledge_sources(id), content TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS reminders (
  id TEXT PRIMARY KEY, contact_id TEXT NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
  body TEXT NOT NULL, due TEXT, done INTEGER NOT NULL DEFAULT 0, created TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS audit_logs (
  id TEXT PRIMARY KEY, contact_id TEXT NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
  action TEXT NOT NULL, created TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS model_configs (id INTEGER PRIMARY KEY CHECK (id=1), config TEXT NOT NULL);

CREATE TABLE IF NOT EXISTS mobile_events (
  contact_id TEXT NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
  scope TEXT NOT NULL, incoming_id TEXT NOT NULL, state TEXT NOT NULL
    CHECK(state IN ('seen','pending','held','sending','sent','blocked','uncertain')),
  outgoing_id TEXT, draft TEXT, updated TEXT NOT NULL,
  PRIMARY KEY(scope,incoming_id)
);
CREATE INDEX IF NOT EXISTS mobile_pending ON mobile_events(scope,state);

CREATE TABLE IF NOT EXISTS momo_watch_bindings (
  scope TEXT PRIMARY KEY, contact_id TEXT NOT NULL REFERENCES contacts(id) ON DELETE CASCADE, anchors TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS momo_watch_drafts (
  scope TEXT PRIMARY KEY REFERENCES momo_watch_bindings(scope) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS nearby_greetings (
  identity TEXT PRIMARY KEY, state TEXT NOT NULL CHECK(state IN ('pending','sent','uncertain'))
);

INSERT OR IGNORE INTO platforms(id,name) VALUES ('momo','陌陌');
INSERT OR IGNORE INTO users VALUES (1, '{}');
INSERT OR IGNORE INTO user_style_profiles VALUES (1, '{}');
