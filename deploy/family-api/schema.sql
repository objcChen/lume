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

-- Keep validators unique even after a slot is deleted and recreated.
CREATE SEQUENCE IF NOT EXISTS lume_clipboard_revision MAXVALUE 9007199254740991;
CREATE TABLE IF NOT EXISTS lume_clipboard (
    owner_sub text PRIMARY KEY,
    content text NOT NULL CHECK (octet_length(content) BETWEEN 1 AND 65536),
    device_name text NOT NULL DEFAULT '' CHECK (octet_length(device_name) <= 128),
    revision bigint NOT NULL DEFAULT nextval('lume_clipboard_revision')
        CHECK (revision BETWEEN 1 AND 9007199254740991),
    updated_at timestamptz NOT NULL DEFAULT now(),
    expires_at timestamptz
);

CREATE TABLE IF NOT EXISTS lume_clipboard_tokens (
    owner_sub text PRIMARY KEY,
    token_hash text NOT NULL UNIQUE CHECK (octet_length(token_hash) = 64),
    created_at timestamptz NOT NULL DEFAULT now()
);

-- Migrate existing text slots in place. Each upload has a durable record before
-- S3 sees the PUT, including uploads that never reach the publication transaction.
CREATE TABLE IF NOT EXISTS lume_clipboard_objects (
    object_key text PRIMARY KEY CHECK (object_key ~ '^lume/clipboard/[a-f0-9]{32}$'),
    name text NOT NULL,
    mime_type text NOT NULL,
    byte_size bigint NOT NULL CHECK (byte_size BETWEEN 0 AND 104857600),
    collect_after timestamptz NOT NULL DEFAULT (now() + interval '1 hour')
);
CREATE INDEX IF NOT EXISTS lume_clipboard_objects_gc ON lume_clipboard_objects(collect_after);
ALTER TABLE lume_clipboard ADD COLUMN IF NOT EXISTS object_key text REFERENCES lume_clipboard_objects;
ALTER TABLE lume_clipboard ALTER COLUMN content DROP NOT NULL;
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='lume_clipboard'::regclass
                   AND conname='lume_clipboard_payload_check') THEN
        ALTER TABLE lume_clipboard ADD CONSTRAINT lume_clipboard_payload_check
            CHECK (num_nonnulls(content,object_key)=1);
    END IF;
END $$;
CREATE UNIQUE INDEX IF NOT EXISTS lume_clipboard_object_ref ON lume_clipboard(object_key)
    WHERE object_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS lume_clipboard_file_expiry ON lume_clipboard(expires_at)
    WHERE object_key IS NOT NULL;
CREATE OR REPLACE FUNCTION release_clipboard_object() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF OLD.object_key IS NOT NULL AND
       (TG_OP='DELETE' OR OLD.object_key IS DISTINCT FROM NEW.object_key) THEN
        UPDATE lume_clipboard_objects SET collect_after=now() WHERE object_key=OLD.object_key;
    END IF;
    RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS lume_clipboard_release_object ON lume_clipboard;
CREATE TRIGGER lume_clipboard_release_object AFTER UPDATE OF object_key OR DELETE ON lume_clipboard
    FOR EACH ROW EXECUTE FUNCTION release_clipboard_object();
