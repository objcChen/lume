"""Account-scoped text and file clipboard."""

import hashlib
import re
import secrets
import tempfile
from uuid import uuid4

from clipboard_storage import ClipboardStorage, MAX_FILE_SIZE, STORAGE_ERRORS

import psycopg
from flask import abort, g, jsonify, make_response, request

SLOT = "/v2/clipboard"
# A single valid byte can occupy six bytes in escaped JSON (e.g. a tab).
MAX_CLIPBOARD_BODY = 6 * (65536 + 128) + 4096


def token_hash(token):
    if not re.fullmatch(r"lcb_[A-Za-z0-9_-]{43}", token):
        return None
    return hashlib.sha256(token.encode("ascii")).hexdigest()


def use_clipboard_token(authorization):
    scheme, _, token = authorization.partition(" ")
    if scheme.lower() != "bearer" or not token.startswith("lcb_"):
        return False
    digest = token_hash(token)
    if (
        not digest
        or request.endpoint
        not in {"clipboard_slot", "clipboard_item", "clipboard_file"}
        or request.method not in {"GET", "HEAD", "PUT", "DELETE"}
    ):
        abort(401)
    g.clipboard_hash = digest
    return True


def checked_text(value, low, high):
    if isinstance(value, str) and "\x00" not in value:
        try:
            if low <= len(value.encode("utf-8")) <= high:
                return value
        except UnicodeEncodeError:
            pass
    abort(400)


def metadata(revision, updated, expires):
    return dict(
        revision=revision,
        updatedAt=updated.isoformat(),
        expiresAt=expires.isoformat() if expires else None,
    )


def authorized_owner(db):
    if "clipboard_hash" not in g:
        return g.subject
    row = db.execute(
        "SELECT owner_sub FROM lume_clipboard_tokens WHERE token_hash=%s FOR SHARE",
        (g.clipboard_hash,),
    ).fetchone()
    if not row:
        abort(401)
    return row[0]


def read_slot(db, owner, *, include_files=False):
    since = request.args.get("since_rev")
    if since is not None and not re.fullmatch(r"[0-9]{1,16}", since):
        abort(400)
    row = db.execute(
        """
        SELECT s.content, s.device_name, s.revision, s.updated_at, s.expires_at,
               o.name, o.mime_type, o.byte_size
        FROM lume_clipboard s LEFT JOIN lume_clipboard_objects o USING (object_key)
        WHERE s.owner_sub=%s AND (s.expires_at IS NULL OR s.expires_at > statement_timestamp())
    """,
        (owner,),
    ).fetchone()
    if not row:
        return "", 204
    content, device, rev, updated, expires, name, mime, size = row
    if name is not None and not include_files:
        return "", 204
    if (since is not None and int(since) == rev) or request.if_none_match.contains_weak(
        str(rev)
    ):
        response = make_response("", 304)
    else:
        data = dict(deviceName=device, **metadata(rev, updated, expires))
        if name is not None:
            data.update(kind="file", name=name, mimeType=mime, size=size)
        else:
            data["content"] = content
            if include_files:
                data["kind"] = "text"
        response = jsonify(data)
    response.set_etag(str(rev))
    return response


def replace_slot(db, owner, device, ttl, *, content=None, object_key=None):
    row = db.execute(
        """
        INSERT INTO lume_clipboard(owner_sub, content, object_key, device_name, updated_at, expires_at)
        VALUES (%s,%s,%s,%s,statement_timestamp(),statement_timestamp() + %s * interval '1 second')
        ON CONFLICT(owner_sub) DO UPDATE SET content=excluded.content, object_key=excluded.object_key,
            device_name=excluded.device_name, updated_at=excluded.updated_at, expires_at=excluded.expires_at,
            revision=nextval('lume_clipboard_revision')
        RETURNING revision, updated_at, expires_at
    """,
        (owner, content, object_key, device, ttl),
    ).fetchone()
    return metadata(*row)


def write_slot(db, owner):
    request.max_content_length = MAX_CLIPBOARD_BODY
    if request.content_length and request.content_length > MAX_CLIPBOARD_BODY:
        abort(400)
    body = request.get_json()
    if not isinstance(body, dict):
        abort(400)
    content = checked_text(body.get("content"), 1, 65536)
    device = checked_text(body.get("deviceName", ""), 0, 128)
    ttl = body.get("ttlSeconds", 86400)
    if ttl is not None and (type(ttl) is not int or not 1 <= ttl <= 2147483647):
        abort(400)
    return replace_slot(db, owner, device, ttl, content=content)


def write_file(db, owner, store):
    # Read one extra byte to distinguish exact-limit EOF from an oversized chunked body.
    request.max_content_length = MAX_FILE_SIZE + 1
    if request.content_length is not None and request.content_length > MAX_FILE_SIZE:
        abort(413)
    name = checked_text(request.args.get("name"), 1, 255)
    if (
        name in {".", ".."}
        or not name.strip()
        or re.search(r"[\\/\x00-\x1f\x7f]", name)
    ):
        abort(400)
    device = checked_text(request.args.get("deviceName", ""), 0, 128)
    mime = request.mimetype or "application/octet-stream"
    if len(mime) > 127 or not re.fullmatch(
        r"[a-zA-Z0-9!#$&^_.+-]+/[a-zA-Z0-9!#$&^_.+-]+", mime
    ):
        abort(400)
    # Release the credential lock while receiving and forwarding a large upload.
    # Recheck the token before publication, so logout/revocation can complete meanwhile.
    db.commit()
    with tempfile.SpooledTemporaryFile(max_size=1024 * 1024) as stream:
        while chunk := request.stream.read(256 * 1024):
            if stream.tell() + len(chunk) > MAX_FILE_SIZE:
                abort(413)
            stream.write(chunk)
        size = stream.tell()
        stream.seek(0)
        key = "lume/clipboard/" + uuid4().hex
        db.execute(
            """
            INSERT INTO lume_clipboard_objects(object_key,name,mime_type,byte_size)
            VALUES (%s,%s,%s,%s)
        """,
            (key, name, mime, size),
        )
        db.commit()
        # The committed staging row survives an interrupted or ambiguous S3 PUT.
        # Holding it FOR UPDATE makes garbage collection skip the object in flight.
        if not db.execute(
            "SELECT 1 FROM lume_clipboard_objects WHERE object_key=%s FOR UPDATE",
            (key,),
        ).fetchone():
            abort(503)
        try:
            store.upload(key, name, mime, size, stream)
        except STORAGE_ERRORS:
            abort(503)
    if authorized_owner(db) != owner:
        abort(401)
    info = replace_slot(db, owner, device, 86400, object_key=key)
    db.execute(
        "UPDATE lume_clipboard_objects SET collect_after='infinity' WHERE object_key=%s",
        (key,),
    )
    return dict(
        kind="file", name=name, mimeType=mime, size=size, deviceName=device, **info
    )


def download_link(db, owner, store):
    revision = request.args.get("revision", "")
    if (
        not re.fullmatch(r"[1-9][0-9]{0,15}", revision)
        or int(revision) > 9007199254740991
    ):
        abort(400)
    row = db.execute(
        """
        SELECT object_key, revision, floor(extract(epoch FROM expires_at - statement_timestamp()))
        FROM lume_clipboard WHERE owner_sub=%s AND (expires_at IS NULL OR expires_at > statement_timestamp())
        FOR SHARE
    """,
        (owner,),
    ).fetchone()
    if not row:
        abort(404)
    key, rev, seconds = row
    if rev != int(revision):
        abort(409)
    if not key or seconds < 1:
        abort(404)
    try:
        return {"url": store.download_url(key, min(int(seconds), 300))}
    except STORAGE_ERRORS:
        abort(503)


def register_clipboard(app, dsn, config):
    store = ClipboardStorage(config)
    app.extensions["clipboard_storage"] = store

    @app.route(SLOT, methods=["GET", "PUT", "DELETE"])
    def clipboard_slot():
        with psycopg.connect(dsn) as db:
            owner = authorized_owner(db)
            if request.method in {"GET", "HEAD"}:
                return read_slot(db, owner)
            if request.method == "PUT":
                return write_slot(db, owner)
            db.execute("DELETE FROM lume_clipboard WHERE owner_sub=%s", (owner,))
            return "", 204

    @app.get(SLOT + "/item")
    def clipboard_item():
        with psycopg.connect(dsn) as db:
            return read_slot(db, authorized_owner(db), include_files=True)

    @app.route(SLOT + "/file", methods=["GET", "PUT"])
    def clipboard_file():
        with psycopg.connect(dsn) as db:
            owner = authorized_owner(db)
            if request.method == "PUT":
                return write_file(db, owner, store)
            return download_link(db, owner, store)

    @app.route(SLOT + "/token", methods=["POST", "DELETE", "HEAD"])
    def clipboard_credentials():
        with psycopg.connect(dsn) as db:
            if request.method == "HEAD":
                digest = token_hash(request.headers.get("X-Clipboard-Token", ""))
                if (
                    not digest
                    or not db.execute(
                        """
                    SELECT 1 FROM lume_clipboard_tokens WHERE owner_sub=%s AND token_hash=%s
                """,
                        (g.subject, digest),
                    ).fetchone()
                ):
                    abort(403)
                return "", 204
            if request.method == "DELETE":
                db.execute(
                    "DELETE FROM lume_clipboard_tokens WHERE owner_sub=%s", (g.subject,)
                )
                return "", 204
            token = "lcb_" + secrets.token_urlsafe(32)
            insert = "INSERT INTO lume_clipboard_tokens(owner_sub, token_hash) VALUES (%s,%s) ON CONFLICT(owner_sub) "
            conflict = (
                "DO NOTHING"
                if request.if_none_match.star_tag
                else "DO UPDATE SET token_hash=excluded.token_hash, created_at=excluded.created_at"
            )
            row = db.execute(
                insert + conflict + " RETURNING created_at",
                (g.subject, token_hash(token)),
            ).fetchone()
            if not row:
                abort(412)
            return {"token": token, "createdAt": row[0].isoformat()}
