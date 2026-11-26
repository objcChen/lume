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
