CREATE TABLE IF NOT EXISTS shared_documents (
    id uuid PRIMARY KEY,
    owner_sub text NOT NULL,
    head bigint NOT NULL DEFAULT 0 CHECK (head BETWEEN 0 AND 9007199254740991)
);
CREATE INDEX IF NOT EXISTS shared_documents_owner ON shared_documents(owner_sub);

CREATE TABLE IF NOT EXISTS shared_members (
    doc_id uuid NOT NULL REFERENCES shared_documents(id) ON DELETE CASCADE,
    member_sub text NOT NULL,
    role text NOT NULL CHECK (role IN ('editor', 'viewer')),
    PRIMARY KEY (doc_id, member_sub)
);
CREATE INDEX IF NOT EXISTS shared_members_subject ON shared_members(member_sub);

CREATE TABLE IF NOT EXISTS shared_updates (
    doc_id uuid NOT NULL REFERENCES shared_documents(id) ON DELETE CASCADE,
    seq bigint NOT NULL CHECK (seq > 0),
    id uuid NOT NULL,
    author_sub text NOT NULL,
    payload bytea NOT NULL CHECK (octet_length(payload) BETWEEN 1 AND 262144),
    PRIMARY KEY (doc_id, seq),
    UNIQUE (doc_id, id)
);

CREATE TABLE IF NOT EXISTS lume_share_identities (
    subject text PRIMARY KEY,
    username text NOT NULL UNIQUE,
    public_key text NOT NULL CHECK (octet_length(public_key) BETWEEN 1 AND 32768)
);

CREATE TABLE IF NOT EXISTS lume_shares (
    id uuid PRIMARY KEY,
    owner_sub text NOT NULL REFERENCES lume_share_identities(subject),
    kind text NOT NULL CHECK (kind IN ('note', 'notebook')),
    source_id text NOT NULL,
    wrapped_key text NOT NULL CHECK (octet_length(wrapped_key) BETWEEN 1 AND 32768)
);
CREATE INDEX IF NOT EXISTS lume_shares_owner ON lume_shares(owner_sub);

CREATE TABLE IF NOT EXISTS lume_share_members (
    share_id uuid NOT NULL REFERENCES lume_shares(id) ON DELETE CASCADE,
    member_sub text NOT NULL REFERENCES lume_share_identities(subject),
    wrapped_key text NOT NULL CHECK (octet_length(wrapped_key) BETWEEN 1 AND 32768),
    PRIMARY KEY (share_id, member_sub)
);
CREATE INDEX IF NOT EXISTS lume_share_members_subject ON lume_share_members(member_sub);

CREATE TABLE IF NOT EXISTS lume_share_entries (
    share_id uuid NOT NULL REFERENCES lume_shares(id) ON DELETE CASCADE,
    id text NOT NULL,
    revision bigint NOT NULL DEFAULT 1 CHECK (revision BETWEEN 1 AND 9007199254740991),
    cipher text NOT NULL CHECK (octet_length(cipher) BETWEEN 1 AND 262144),
    head bigint NOT NULL DEFAULT 0 CHECK (head BETWEEN 0 AND 9007199254740991),
    PRIMARY KEY (share_id, id)
);

CREATE TABLE IF NOT EXISTS lume_share_updates (
    share_id uuid NOT NULL,
    entry_id text NOT NULL,
    seq bigint NOT NULL CHECK (seq BETWEEN 1 AND 9007199254740991),
    id uuid NOT NULL,
    author_sub text NOT NULL REFERENCES lume_share_identities(subject),
    cipher text NOT NULL CHECK (octet_length(cipher) BETWEEN 1 AND 262144),
    PRIMARY KEY (share_id, entry_id, seq),
    UNIQUE (share_id, entry_id, id),
    FOREIGN KEY (share_id, entry_id) REFERENCES lume_share_entries(share_id, id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS lume_share_editing (
    share_id uuid NOT NULL,
    entry_id text NOT NULL,
    subject text NOT NULL REFERENCES lume_share_identities(subject) ON DELETE CASCADE,
    expires_at timestamptz NOT NULL,
    PRIMARY KEY (share_id, entry_id, subject),
    FOREIGN KEY (share_id, entry_id) REFERENCES lume_share_entries(share_id, id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS lume_share_editing_expiry ON lume_share_editing(expires_at);
