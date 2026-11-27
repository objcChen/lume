"""Account-bound shares with opaque snapshots and ordered encrypted updates."""

import json
import re
import ssl
from urllib.error import HTTPError, URLError
from urllib.request import HTTPSHandler, ProxyHandler, Request, build_opener

from flask import abort, g, request
import psycopg
from psycopg import sql

from identity import NoRedirect

BASE = "/v2/shares"
SHARE = BASE + "/<uuid:share_id>"
ENTRY = SHARE + "/entries/<entry_id>"
UPDATES = ENTRY + "/updates"
USERNAME = re.compile(r"[a-z0-9][a-z0-9_-]{2,31}")
ITEM_ID = re.compile(r"[a-zA-Z0-9_-]{1,255}")
ACCOUNT_DOMAIN = "accounts.lume.objchen.cn"
MAX_INTEGER = 9007199254740991
MAX_KEY = 32768
MAX_CIPHER = 262144


def json_body():
    body = request.get_json()
    if not isinstance(body, dict):
        abort(400)
    return body


def opaque(body, field, maximum):
    value = body.get(field)
    if not isinstance(value, str) or not value or len(value) > maximum or "\0" in value:
        abort(400)
    try:
        if len(value.encode()) > maximum:
            abort(400)
    except UnicodeEncodeError:
        abort(400)
    return value


def item_id(value):
    if not isinstance(value, str) or not ITEM_ID.fullmatch(value):
        abort(400)
    return value


def account_username(http, url):
    upstream = Request(
        url,
        headers={
            "Authorization": request.headers["Authorization"],
            "Accept": "application/json",
        },
    )
    try:
        with http.open(upstream, timeout=4) as response:
            payload = response.read(65537)
            if len(payload) > 65536:
                abort(503)
            profile = json.loads(payload)
    except HTTPError as error:
        if error.code in (401, 403, 404):
            abort(403)
        abort(503)
    except (URLError, OSError, ValueError):
        abort(503)
    if not isinstance(profile, dict) or profile.get("id") != g.subject:
        abort(403)
    email = profile.get("email")
    if not isinstance(email, str):
        abort(403)
    username, _, domain = email.lower().partition("@")
    if domain != ACCOUNT_DOMAIN or not USERNAME.fullmatch(username):
        abort(403)
    return username


def share_access(db, share_id, *, changing=False, owner_only=False):
    # Membership mutations and every content write take the same root lock.
    # Waiting requests read memberships after the preceding transaction commits.
    lock = sql.SQL("FOR UPDATE") if changing else sql.SQL("FOR SHARE")
    share = db.execute(
        sql.SQL("SELECT owner_sub,kind,source_id FROM lume_shares WHERE id=%s ") + lock,
        (share_id,),
    ).fetchone()
    if not share:
        abort(404)
    owner, kind, source_id = share
    if owner != g.subject:
        member = db.execute(
            "SELECT 1 FROM lume_share_members WHERE share_id=%s AND member_sub=%s",
            (share_id, g.subject),
        ).fetchone()
        if not member:
            abort(404)
        if owner_only:
            abort(403)
    return kind, source_id


def read_entry(db, share_id, entry_id):
    return db.execute(
        "SELECT revision,cipher,head FROM lume_share_entries WHERE share_id=%s AND id=%s",
        (share_id, entry_id),
    ).fetchone()


def register_integrated_sharing(app, dsn, config):
    url = config.get("SHARED_USER_URL", "http://notesnook-server:5264/users")
    tls = ssl.create_default_context(cafile=config.get("SHARED_CA_FILE"))
    http = build_opener(ProxyHandler({}), NoRedirect(), HTTPSHandler(context=tls))

    @app.put(BASE + "/identity")
    def bind_share_identity():
        public_key = opaque(json_body(), "publicKey", MAX_KEY)
        username = account_username(http, url)
        with psycopg.connect(dsn) as db:
            db.execute(
                """INSERT INTO lume_share_identities(subject,username,public_key)
                   VALUES(%s,%s,%s) ON CONFLICT DO NOTHING""",
                (g.subject, username, public_key),
            )
            existing = db.execute(
                "SELECT username,public_key FROM lume_share_identities WHERE subject=%s",
                (g.subject,),
            ).fetchone()
            if existing != (username, public_key):
                abort(409)
        return {"subject": g.subject, "publicKey": public_key}

    @app.get(BASE + "/identity/<username>")
    def get_share_identity(username):
        with psycopg.connect(dsn) as db:
            result = lookup_identity(db, username)
        return {"subject": result[0], "publicKey": result[1]}

    @app.get(BASE)
    def list_shares():
        with psycopg.connect(dsn) as db:
            rows = db.execute(
                """
                SELECT s.id,s.kind,s.source_id,s.owner_sub,
                       CASE WHEN s.owner_sub=%s THEN 'owner' ELSE 'editor' END,
                       COALESCE(m.wrapped_key,s.wrapped_key),
                       COALESCE(e.entries,'[]'::jsonb),
                       COALESCE(members.names,ARRAY[]::text[])
                FROM lume_shares s
                LEFT JOIN lume_share_members m ON m.share_id=s.id AND m.member_sub=%s
                LEFT JOIN LATERAL (
                    SELECT jsonb_agg(jsonb_build_object('id', id, 'revision', revision, 'head', head)
                                     ORDER BY id) AS entries
                    FROM lume_share_entries WHERE share_id=s.id
                ) e ON true
                LEFT JOIN LATERAL (
                    SELECT array_agg(i.username ORDER BY i.username) AS names
                    FROM lume_share_members sm
                    JOIN lume_share_identities i ON i.subject=sm.member_sub
                    WHERE sm.share_id=s.id AND s.owner_sub=%s
                ) members ON true
                WHERE s.owner_sub=%s OR m.member_sub IS NOT NULL ORDER BY s.id
                """,
                (g.subject, g.subject, g.subject, g.subject),
            ).fetchall()
            editing = db.execute(
                """
                SELECT a.share_id,a.entry_id,array_agg(i.username ORDER BY i.username)
                FROM lume_share_editing a
                JOIN lume_shares s ON s.id=a.share_id
                JOIN lume_share_identities i ON i.subject=a.subject
                WHERE a.expires_at>statement_timestamp() AND a.subject<>%s
                    AND (s.owner_sub=%s OR EXISTS (
                        SELECT 1 FROM lume_share_members
                        WHERE share_id=s.id AND member_sub=%s
                    ))
                    AND (s.owner_sub=a.subject OR EXISTS (
                        SELECT 1 FROM lume_share_members
                        WHERE share_id=s.id AND member_sub=a.subject
                    ))
                GROUP BY a.share_id,a.entry_id ORDER BY a.share_id,a.entry_id
                """,
                (g.subject, g.subject, g.subject),
            ).fetchall()
        return {
            "editing": [
                {"shareId": str(share_id), "entryId": entry_id, "usernames": usernames}
                for share_id, entry_id, usernames in editing
            ],
            "shares": [
                {
                    "id": str(share_id),
                    "kind": kind,
                    "sourceId": source_id,
                    "owner": owner,
                    "role": role,
                    "key": key,
                    "entries": entries,
                    "members": members,
                }
                for share_id, kind, source_id, owner, role, key, entries, members in rows
            ]
        }

    @app.put(SHARE)
    def create_share(share_id):
        body = json_body()
        kind = body.get("kind")
        if kind not in ("note", "notebook"):
            abort(400)
        source_id = item_id(body.get("sourceId"))
        key = opaque(body, "key", MAX_KEY)
        with psycopg.connect(dsn) as db:
            if not db.execute(
                "SELECT 1 FROM lume_share_identities WHERE subject=%s", (g.subject,)
            ).fetchone():
                abort(403)
            inserted = db.execute(
                """INSERT INTO lume_shares(id,owner_sub,kind,source_id,wrapped_key)
                   VALUES(%s,%s,%s,%s,%s) ON CONFLICT DO NOTHING RETURNING id""",
                (share_id, g.subject, kind, source_id, key),
            ).fetchone()
            if not inserted:
                existing = db.execute(
                    "SELECT owner_sub,kind,source_id,wrapped_key FROM lume_shares WHERE id=%s",
                    (share_id,),
                ).fetchone()
                if not existing or existing[0] != g.subject:
                    abort(404)
                if existing[1:] != (kind, source_id, key):
                    abort(409)
        return {"id": str(share_id)}, 201 if inserted else 200

    @app.delete(SHARE)
    def delete_share(share_id):
        with psycopg.connect(dsn) as db:
            share_access(db, share_id, changing=True, owner_only=True)
            db.execute("DELETE FROM lume_shares WHERE id=%s", (share_id,))
        return "", 204

    @app.route(SHARE + "/members/<username>", methods=["PUT", "DELETE"])
    def share_member(share_id, username):
        with psycopg.connect(dsn) as db:
            share_access(db, share_id, changing=True, owner_only=True)
            subject, _ = lookup_identity(db, username)
            if subject == g.subject:
                abort(409)
            if request.method == "DELETE":
                db.execute(
                    "DELETE FROM lume_share_editing WHERE share_id=%s AND subject=%s",
                    (share_id, subject),
                )
                db.execute(
                    "DELETE FROM lume_share_members WHERE share_id=%s AND member_sub=%s",
                    (share_id, subject),
                )
            else:
                key = opaque(json_body(), "key", MAX_KEY)
                if not db.execute(
                    "SELECT 1 FROM lume_share_entries WHERE share_id=%s LIMIT 1",
                    (share_id,),
                ).fetchone():
                    abort(409)
                db.execute(
                    """INSERT INTO lume_share_members(share_id,member_sub,wrapped_key)
                       VALUES(%s,%s,%s) ON CONFLICT(share_id,member_sub)
                       DO UPDATE SET wrapped_key=EXCLUDED.wrapped_key""",
                    (share_id, subject, key),
                )
        return "", 204

    @app.get(ENTRY)
    def get_share_entry(share_id, entry_id):
        item_id(entry_id)
        with psycopg.connect(dsn) as db:
            share_access(db, share_id)
            entry = read_entry(db, share_id, entry_id)
            if not entry:
                abort(404)
        revision, cipher, head = entry
        return {"id": entry_id, "revision": revision, "cipher": cipher, "head": head}

    @app.put(ENTRY)
    def put_share_entry(share_id, entry_id):
        item_id(entry_id)
        body = json_body()
        expected = body.get("revision")
        if type(expected) is not int or not 0 <= expected < MAX_INTEGER:
            abort(400)
        cipher = opaque(body, "cipher", MAX_CIPHER)
        with psycopg.connect(dsn) as db:
            kind, source_id = share_access(db, share_id, changing=True)
            if kind == "note" and entry_id != source_id:
                abort(400)
            entry = read_entry(db, share_id, entry_id)
            if entry:
                revision, stored, head = entry
                if expected == revision - 1 and cipher == stored:
                    return {"id": entry_id, "revision": revision, "head": head}, 200
                # An update log is relative to its seed. Changing it after
                # editing begins would make later replicas replay against a
                # different document even if all updates were delivered.
                if expected != revision or head:
                    abort(409)
                db.execute(
                    "UPDATE lume_share_entries SET revision=%s,cipher=%s WHERE share_id=%s AND id=%s",
                    (expected + 1, cipher, share_id, entry_id),
                )
            else:
                if expected != 0:
                    abort(409)
                head = 0
                db.execute(
                    "INSERT INTO lume_share_entries(share_id,id,cipher) VALUES(%s,%s,%s)",
                    (share_id, entry_id, cipher),
                )
        return {"id": entry_id, "revision": expected + 1, "head": head}, (
            200 if entry else 201
        )

    @app.delete(ENTRY)
    def delete_share_entry(share_id, entry_id):
        item_id(entry_id)
        with psycopg.connect(dsn) as db:
            share_access(db, share_id, changing=True, owner_only=True)
            db.execute(
                "DELETE FROM lume_share_entries WHERE share_id=%s AND id=%s",
                (share_id, entry_id),
            )
        return "", 204

    @app.get(UPDATES)
    def list_share_updates(share_id, entry_id):
        item_id(entry_id)
        try:
            after = int(request.args.get("after", "0"))
            limit = int(request.args.get("limit", "32"))
        except ValueError:
            abort(400)
        if not 0 <= after <= MAX_INTEGER or not 1 <= limit <= 32:
            abort(400)
        with psycopg.connect(dsn) as db:
            share_access(db, share_id)
            entry = read_entry(db, share_id, entry_id)
            if not entry:
                abort(404)
            head = entry[2]
            if after > head:
                abort(409)
            rows = db.execute(
                """SELECT id,seq,cipher FROM lume_share_updates
                   WHERE share_id=%s AND entry_id=%s AND seq>%s ORDER BY seq LIMIT %s""",
                (share_id, entry_id, after, limit),
            ).fetchall()
        cursor = rows[-1][1] if rows else after
        return {
            "updates": [
                {"id": str(key), "seq": seq, "cipher": cipher}
                for key, seq, cipher in rows
            ],
            "next": cursor,
            "has_more": cursor < head,
        }

    @app.put(ENTRY + "/editing")
    def mark_share_editing(share_id, entry_id):
        item_id(entry_id)
        if entry_id == "notebook-metadata":
            abort(404)
        with psycopg.connect(dsn) as db:
            share_access(db, share_id, changing=True)
            if not read_entry(db, share_id, entry_id):
                abort(404)
            db.execute(
                """DELETE FROM lume_share_editing WHERE (share_id,entry_id,subject) IN (
                       SELECT share_id,entry_id,subject FROM lume_share_editing
                       WHERE expires_at<=statement_timestamp() FOR UPDATE SKIP LOCKED
                   )"""
            )
            db.execute(
                """INSERT INTO lume_share_editing(share_id,entry_id,subject,expires_at)
                   VALUES(%s,%s,%s,statement_timestamp()+INTERVAL '8 seconds')
                   ON CONFLICT(share_id,entry_id,subject)
                   DO UPDATE SET expires_at=EXCLUDED.expires_at""",
                (share_id, entry_id, g.subject),
            )
        return "", 204

    @app.put(UPDATES + "/<uuid:update_id>")
    def append_share_update(share_id, entry_id, update_id):
        item_id(entry_id)
        cipher = opaque(json_body(), "cipher", MAX_CIPHER)
        with psycopg.connect(dsn) as db:
            share_access(db, share_id, changing=True)
            entry = read_entry(db, share_id, entry_id)
            if not entry:
                abort(404)
            existing = db.execute(
                """SELECT seq,cipher,author_sub FROM lume_share_updates
                   WHERE share_id=%s AND entry_id=%s AND id=%s""",
                (share_id, entry_id, update_id),
            ).fetchone()
            if existing:
                seq, stored, author = existing
                if stored != cipher or author != g.subject:
                    abort(409)
                return {"seq": seq}, 200
            head = entry[2]
            if head >= MAX_INTEGER:
                abort(409)
            seq = head + 1
            db.execute(
                """INSERT INTO lume_share_updates(share_id,entry_id,id,seq,author_sub,cipher)
                   VALUES(%s,%s,%s,%s,%s,%s)""",
                (share_id, entry_id, update_id, seq, g.subject, cipher),
            )
            db.execute(
                "UPDATE lume_share_entries SET head=%s WHERE share_id=%s AND id=%s",
                (seq, share_id, entry_id),
            )
        return {"seq": seq}, 201


def lookup_identity(db, username):
    username = username.strip().lower()
    if not USERNAME.fullmatch(username):
        abort(400)
    result = db.execute(
        "SELECT subject,public_key FROM lume_share_identities WHERE username=%s",
        (username,),
    ).fetchone()
    if not result:
        abort(404)
    return result
