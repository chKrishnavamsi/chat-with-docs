-- Idempotent: runs on every start. __APP_ROLE__ is the restricted role (see db.ts).
CREATE EXTENSION IF NOT EXISTS vector;

-- System tables: only the owning connection may touch them.
CREATE TABLE IF NOT EXISTS users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email text NOT NULL UNIQUE,
  password_hash text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS sessions (
  token_hash text PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  expires_at timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS sessions_user_idx ON sessions (user_id);

-- Sign-ups waiting for their emailed code. The key is a hash of the token the browser holds.
CREATE TABLE IF NOT EXISTS pending_signups (
  token_hash text PRIMARY KEY,
  email text NOT NULL,
  password_hash text NOT NULL,
  code_hash text NOT NULL, -- HMAC of the code, keyed with the token, which is not stored
  attempts int NOT NULL DEFAULT 0,
  sent_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS pending_signups_email_idx ON pending_signups (email);

-- Verification mails sent on a day, by everyone.
CREATE TABLE IF NOT EXISTS mail_daily (
  day date PRIMARY KEY,
  sent int NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS usage_daily (
  user_id uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  day date NOT NULL,
  questions int NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, day)
);

-- Questions asked by everyone on a day. No user key, so deleting an account does not lower it.
CREATE TABLE IF NOT EXISTS usage_global (
  day date PRIMARY KEY,
  questions int NOT NULL DEFAULT 0
);

-- User data. Children reference (parent id, user_id) because foreign key checks ignore
-- row-level security: a row can only hang off a parent with the same owner.
CREATE TABLE IF NOT EXISTS documents (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  name text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('pdf', 'docx', 'txt', 'md')),
  version int NOT NULL DEFAULT 1,
  status text NOT NULL DEFAULT 'processing' CHECK (status IN ('processing', 'ready', 'failed')),
  error text,
  file bytea NOT NULL,
  size int NOT NULL,
  pages int,
  unreadable_pages int[] NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  attempts int NOT NULL DEFAULT 0, -- times processing of this version has been started
  UNIQUE (id, user_id)
);
-- For databases created before the column existed.
ALTER TABLE documents ADD COLUMN IF NOT EXISTS attempts int NOT NULL DEFAULT 0;
CREATE INDEX IF NOT EXISTS documents_user_idx ON documents (user_id);

CREATE TABLE IF NOT EXISTS chunks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  document_id uuid NOT NULL,
  user_id uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  ordinal int NOT NULL,
  page int,
  section text,
  char_start int NOT NULL,
  char_end int NOT NULL,
  blocks jsonb NOT NULL,
  text text NOT NULL,
  embedding vector(384),
  tsv tsvector GENERATED ALWAYS AS (to_tsvector('english', text)) STORED,
  FOREIGN KEY (document_id, user_id) REFERENCES documents (id, user_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS chunks_document_idx ON chunks (document_id, ordinal);
CREATE INDEX IF NOT EXISTS chunks_user_idx ON chunks (user_id);
CREATE INDEX IF NOT EXISTS chunks_tsv_idx ON chunks USING gin (tsv);

CREATE TABLE IF NOT EXISTS conversations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  title text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id, user_id)
);
CREATE INDEX IF NOT EXISTS conversations_user_idx ON conversations (user_id);

CREATE TABLE IF NOT EXISTS messages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  conversation_id uuid NOT NULL,
  user_id uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  role text NOT NULL CHECK (role IN ('user', 'assistant')),
  status text CHECK (status IN ('answered', 'not_found', 'unreliable', 'redacted')),
  content text NOT NULL DEFAULT '',
  citations jsonb NOT NULL DEFAULT '[]',
  passages jsonb NOT NULL DEFAULT '[]',
  sources jsonb NOT NULL DEFAULT '[]', -- [{documentId, version}]
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (conversation_id, user_id) REFERENCES conversations (id, user_id) ON DELETE CASCADE
);
-- Files that were not searched for an answer, because they were still processing or had failed.
ALTER TABLE messages ADD COLUMN IF NOT EXISTS notice text;
-- The order messages were written in. Timestamps can tie (PGlite's clock is coarse).
ALTER TABLE messages ADD COLUMN IF NOT EXISTS seq bigint GENERATED ALWAYS AS IDENTITY;
CREATE INDEX IF NOT EXISTS messages_conversation_seq_idx ON messages (conversation_id, seq);
CREATE INDEX IF NOT EXISTS messages_conversation_idx ON messages (conversation_id, created_at);
CREATE INDEX IF NOT EXISTS messages_user_idx ON messages (user_id);

-- Privileges: user data only.
GRANT USAGE ON SCHEMA public TO __APP_ROLE__;
REVOKE ALL ON users, sessions, usage_daily, usage_global, pending_signups, mail_daily FROM __APP_ROLE__;
GRANT SELECT, INSERT, UPDATE, DELETE ON documents, chunks, conversations, messages TO __APP_ROLE__;

-- Row-level security. app_rows limits the app role to its own rows; owner_rows lets the
-- migrating role (asSystem) work although security is forced on the owner too.
-- An unset or empty app.user_id matches nothing.
ALTER TABLE documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE documents FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS app_rows ON documents;
CREATE POLICY app_rows ON documents TO __APP_ROLE__
  USING (user_id = nullif(current_setting('app.user_id', true), '')::uuid)
  WITH CHECK (user_id = nullif(current_setting('app.user_id', true), '')::uuid);
DROP POLICY IF EXISTS owner_rows ON documents;
CREATE POLICY owner_rows ON documents TO CURRENT_USER USING (true) WITH CHECK (true);

ALTER TABLE chunks ENABLE ROW LEVEL SECURITY;
ALTER TABLE chunks FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS app_rows ON chunks;
CREATE POLICY app_rows ON chunks TO __APP_ROLE__
  USING (user_id = nullif(current_setting('app.user_id', true), '')::uuid)
  WITH CHECK (user_id = nullif(current_setting('app.user_id', true), '')::uuid);
DROP POLICY IF EXISTS owner_rows ON chunks;
CREATE POLICY owner_rows ON chunks TO CURRENT_USER USING (true) WITH CHECK (true);

ALTER TABLE conversations ENABLE ROW LEVEL SECURITY;
ALTER TABLE conversations FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS app_rows ON conversations;
CREATE POLICY app_rows ON conversations TO __APP_ROLE__
  USING (user_id = nullif(current_setting('app.user_id', true), '')::uuid)
  WITH CHECK (user_id = nullif(current_setting('app.user_id', true), '')::uuid);
DROP POLICY IF EXISTS owner_rows ON conversations;
CREATE POLICY owner_rows ON conversations TO CURRENT_USER USING (true) WITH CHECK (true);

ALTER TABLE messages ENABLE ROW LEVEL SECURITY;
ALTER TABLE messages FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS app_rows ON messages;
CREATE POLICY app_rows ON messages TO __APP_ROLE__
  USING (user_id = nullif(current_setting('app.user_id', true), '')::uuid)
  WITH CHECK (user_id = nullif(current_setting('app.user_id', true), '')::uuid);
DROP POLICY IF EXISTS owner_rows ON messages;
CREATE POLICY owner_rows ON messages TO CURRENT_USER USING (true) WITH CHECK (true);

-- System tables get the owner policy only: with no policy of their own, every other role is
-- denied, whatever it has been granted.
ALTER TABLE users ENABLE ROW LEVEL SECURITY;
ALTER TABLE users FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS owner_rows ON users;
CREATE POLICY owner_rows ON users TO CURRENT_USER USING (true) WITH CHECK (true);

ALTER TABLE sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE sessions FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS owner_rows ON sessions;
CREATE POLICY owner_rows ON sessions TO CURRENT_USER USING (true) WITH CHECK (true);

ALTER TABLE usage_daily ENABLE ROW LEVEL SECURITY;
ALTER TABLE usage_daily FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS owner_rows ON usage_daily;
CREATE POLICY owner_rows ON usage_daily TO CURRENT_USER USING (true) WITH CHECK (true);

ALTER TABLE usage_global ENABLE ROW LEVEL SECURITY;
ALTER TABLE usage_global FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS owner_rows ON usage_global;
CREATE POLICY owner_rows ON usage_global TO CURRENT_USER USING (true) WITH CHECK (true);

ALTER TABLE pending_signups ENABLE ROW LEVEL SECURITY;
ALTER TABLE pending_signups FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS owner_rows ON pending_signups;
CREATE POLICY owner_rows ON pending_signups TO CURRENT_USER USING (true) WITH CHECK (true);

ALTER TABLE mail_daily ENABLE ROW LEVEL SECURITY;
ALTER TABLE mail_daily FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS owner_rows ON mail_daily;
CREATE POLICY owner_rows ON mail_daily TO CURRENT_USER USING (true) WITH CHECK (true);
