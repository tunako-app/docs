-- Docs keeps metadata only: sessions and WOPI locks, findings of each opening, templates, provenance, settings.
-- No file bytes and no copy of the versions: Drive holds both.

CREATE TABLE settings (
  key   text PRIMARY KEY,
  value jsonb NOT NULL
);

CREATE TABLE template_categories (
  id       uuid PRIMARY KEY,
  name     text NOT NULL UNIQUE,
  position integer NOT NULL DEFAULT 0
);

-- A company template is a Drive file the admin registered (file_id); a built-in one has none (generated).
CREATE TABLE templates (
  id           uuid PRIMARY KEY,
  name         text NOT NULL,
  description  text,
  kind         text NOT NULL CHECK (kind IN ('text', 'spreadsheet', 'presentation')),
  format       text NOT NULL,
  source       text NOT NULL CHECK (source IN ('company', 'builtin')),
  category_id  uuid NOT NULL REFERENCES template_categories (id),
  file_id      text,
  builtin_key  text UNIQUE,
  merge_source text NOT NULL DEFAULT 'none' CHECK (merge_source IN ('none', 'crm-opportunity')),
  onboarding   boolean NOT NULL DEFAULT false,
  created_by   text,
  updated_at   timestamptz NOT NULL DEFAULT now()
);

-- Where a document came from (DOC-025). Created by Docs only; a file uploaded in Drive has no row.
CREATE TABLE documents (
  file_id       text PRIMARY KEY,
  template_id   uuid REFERENCES templates (id) ON DELETE SET NULL,
  template_name text,
  origin_urn    text,
  created_by    text NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now()
);

-- One row per tab: the WOPI access token (stored hashed) is bound to this user, this file and this level.
CREATE TABLE sessions (
  id          uuid PRIMARY KEY,
  file_id     text NOT NULL,
  user_id     text NOT NULL,
  user_name   text NOT NULL,
  color       text NOT NULL,
  access      text NOT NULL CHECK (access IN ('edit', 'comment', 'read')),
  version     integer NOT NULL,
  device      text NOT NULL DEFAULT 'desktop',
  token_hash  text NOT NULL UNIQUE,
  created_at  timestamptz NOT NULL DEFAULT now(),
  expires_at  timestamptz NOT NULL,
  closed_at   timestamptz
);
CREATE INDEX sessions_file ON sessions (file_id) WHERE closed_at IS NULL;
CREATE INDEX sessions_user ON sessions (user_id) WHERE closed_at IS NULL;

CREATE TABLE wopi_locks (
  file_id    text PRIMARY KEY,
  lock       text NOT NULL,
  expires_at timestamptz NOT NULL
);

-- What the engine could not reproduce, computed once per opened version.
CREATE TABLE compat (
  file_id    text NOT NULL,
  version    integer NOT NULL,
  checked_at timestamptz NOT NULL DEFAULT now(),
  result     text NOT NULL CHECK (result IN ('clean', 'deviations', 'not-opened')),
  findings   jsonb NOT NULL DEFAULT '[]',
  name       text NOT NULL,
  note       text,
  PRIMARY KEY (file_id, version)
);

-- The state a Sign request gives a document: pending while it runs, signed once completed.
CREATE TABLE signatures (
  request_urn     text PRIMARY KEY,
  file_id         text NOT NULL,
  version         integer,
  pdf_file_urn    text,
  status          text NOT NULL CHECK (status IN ('pending', 'signed', 'closed', 'draft')),
  signed_file_urn text,
  signed_at       timestamptz,
  signed_by       jsonb NOT NULL DEFAULT '[]',
  updated_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX signatures_file ON signatures (file_id);

CREATE TABLE audit (
  id       uuid PRIMARY KEY,
  at       timestamptz NOT NULL DEFAULT now(),
  type     text NOT NULL,
  actor_id text NOT NULL,
  subject  text,
  detail   jsonb NOT NULL DEFAULT '{}'
);
CREATE INDEX audit_at ON audit (at DESC);

CREATE TABLE fonts (
  id       uuid PRIMARY KEY,
  name     text NOT NULL,
  family   text,
  file_urn text NOT NULL,
  status   text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'loaded', 'failed'))
);

-- A retry of POST /rows with the same key appends once.
CREATE TABLE row_appends (
  file_id text NOT NULL,
  key     text NOT NULL,
  result  jsonb NOT NULL,
  PRIMARY KEY (file_id, key)
);

-- The Invoicerr connector: the API key is stored encrypted (AES-256-GCM, key from DOCS_SECRET_KEY).
CREATE TABLE connectors (
  name       text PRIMARY KEY,
  enabled    boolean NOT NULL DEFAULT false,
  base_url   text NOT NULL,
  secret_enc text
);

-- Who was notified of which comment: a mention is sent once per person (DOC-015).
CREATE TABLE comment_mentions (
  file_id    text NOT NULL,
  comment_id text NOT NULL,
  user_id    text NOT NULL,
  PRIMARY KEY (file_id, comment_id, user_id)
);

-- Who the person has opened lately is Drive's; Docs only remembers what Drive cannot: the lifecycle copies done.
CREATE TABLE onboarding_copies (
  employee_urn text NOT NULL,
  template_id  uuid NOT NULL,
  file_id      text NOT NULL,
  PRIMARY KEY (employee_urn, template_id)
);
