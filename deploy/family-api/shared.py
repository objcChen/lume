"""Loopback API for per-document access and ordered opaque updates."""

import base64
import os
from pathlib import Path

from flask import Flask, abort, g, request
import psycopg
from psycopg import sql
from waitress import serve
from werkzeug.exceptions import HTTPException

from clipboard import register_clipboard, use_clipboard_token
from clipboard_storage import MAX_FILE_SIZE
from identity import Identity, valid_subject
from integrated import register_integrated_sharing

from model_gateway import register_models
from registration import register_signup

MAX_UPDATE = 256 * 1024
BASE = "/v1/documents"
DOCUMENT = BASE + "/<uuid:doc>"
MEMBER = DOCUMENT + "/members/<subject>"


def initialize(dsn):
    with psycopg.connect(dsn) as db:
        db.execute("SELECT pg_advisory_xact_lock(6922240617498)")
        db.execute(Path(__file__).with_name("schema.sql").read_text())


def access(db, doc, subject, *, changing=False):
    # Every membership change and append takes the same lock. Check the member
    # row after acquiring it so a waiting request observes a committed revocation.
    lock = sql.SQL("FOR UPDATE") if changing else sql.SQL("FOR SHARE")
    row = db.execute(
        sql.SQL("SELECT owner_sub,head FROM shared_documents WHERE id=%s ") + lock,
        (doc,),
    ).fetchone()
    if not row:
        abort(404)
    owner, head = row
    if owner == subject:
        return "owner", head
    member = db.execute(
        "SELECT role FROM shared_members WHERE doc_id=%s AND member_sub=%s",
        (doc, subject),
    ).fetchone()
    if not member:
        abort(404)
    return member[0], head


def create_app(config=None):
    config = os.environ if config is None else config
    dsn = config["SHARED_DATABASE_URL"]
    identity = Identity(config)
    app = Flask(__name__, static_folder=None)
    app.config["MAX_CONTENT_LENGTH"] = MAX_UPDATE
    register_clipboard(app, dsn, config)
    register_models(app, config)
    register_signup(app, config.get("LUME_SIGNUP_CODE", ""))
    register_integrated_sharing(app, dsn, config)


    @app.before_request
    def authenticate():
        if request.endpoint == "signup" and request.method == "POST":
            return
        authorization = request.headers.get("Authorization", "")
        if not use_clipboard_token(authorization):
            g.subject = identity.subject(authorization)

    @app.after_request
    def private(response):
        response.headers["Cache-Control"] = "no-store"
        if response.status_code == 401:
            response.headers["WWW-Authenticate"] = "Bearer"
        return response

    @app.errorhandler(HTTPException)
    def api_error(error):
        return {"error": error.name}, error.code

    @app.errorhandler(psycopg.OperationalError)
    def database_unavailable(error):
        return {"error": "Database unavailable"}, 503

    @app.get(BASE)
    def documents():
        with psycopg.connect(dsn) as db:
            rows = db.execute(
                """
                SELECT d.id,COALESCE(m.role,'owner'),d.head FROM shared_documents d
                LEFT JOIN shared_members m ON m.doc_id=d.id AND m.member_sub=%s
                WHERE d.owner_sub=%s OR m.member_sub IS NOT NULL ORDER BY d.id
                """,
                (g.subject, g.subject),
            ).fetchall()
        return {
            "documents": [
                {"id": str(doc), "role": role, "head": head} for doc, role, head in rows
            ]
        }

    @app.put(DOCUMENT)
    def create(doc):
        with psycopg.connect(dsn) as db:
            inserted = db.execute(
                "INSERT INTO shared_documents(id,owner_sub) VALUES(%s,%s) ON CONFLICT DO NOTHING RETURNING id",
                (doc, g.subject),
            ).fetchone()
            if not inserted:
                owner = db.execute(
                    "SELECT owner_sub FROM shared_documents WHERE id=%s", (doc,)
                ).fetchone()
                if not owner or owner[0] != g.subject:
                    abort(404)
        return {"id": str(doc)}, 201 if inserted else 200

    @app.route(MEMBER, methods=["PUT", "DELETE"])
    def change_member(doc, subject):
        with psycopg.connect(dsn) as db:
            role, _ = access(db, doc, g.subject, changing=True)
            if role != "owner":
                abort(403)
            if not valid_subject(subject):
                abort(400)
            if subject == g.subject:
                abort(409)
            if request.method == "DELETE":
                db.execute(
                    "DELETE FROM shared_members WHERE doc_id=%s AND member_sub=%s",
                    (doc, subject),
                )
            else:
                body = request.get_json()
                if not isinstance(body, dict) or body.get("role") not in (
                    "editor",
                    "viewer",
                ):
                    abort(400)
                db.execute(
                    """INSERT INTO shared_members(doc_id,member_sub,role) VALUES(%s,%s,%s)
                            ON CONFLICT(doc_id,member_sub) DO UPDATE SET role=EXCLUDED.role""",
                    (doc, subject, body["role"]),
                )
        return "", 204

    @app.put(DOCUMENT + "/updates/<uuid:update_id>")
    def append(doc, update_id):
        if request.mimetype != "application/octet-stream":
            abort(415)
        payload = request.get_data(cache=False)
        if not payload:
            abort(400)
        with psycopg.connect(dsn) as db:
            role, head = access(db, doc, g.subject, changing=True)
            if role == "viewer":
                abort(403)
            existing = db.execute(
                "SELECT seq,payload,author_sub FROM shared_updates WHERE doc_id=%s AND id=%s",
                (doc, update_id),
            ).fetchone()
            if existing:
                seq, stored, author = existing
                if stored != payload or author != g.subject:
                    abort(409)
                return {"seq": seq}, 200
            seq = head + 1
            db.execute(
                "INSERT INTO shared_updates(doc_id,seq,id,author_sub,payload) VALUES(%s,%s,%s,%s,%s)",
                (doc, seq, update_id, g.subject, payload),
            )
            db.execute("UPDATE shared_documents SET head=%s WHERE id=%s", (seq, doc))
        return {"seq": seq}, 201

    @app.get(DOCUMENT + "/updates")
    def updates(doc):
        try:
            after = int(request.args.get("after", "0"))
            limit = int(request.args.get("limit", "32"))
        except ValueError:
            abort(400)
        if not 0 <= after <= 9007199254740991 or not 1 <= limit <= 32:
            abort(400)
        with psycopg.connect(dsn) as db:
            role, head = access(db, doc, g.subject)
            if after > head:
                abort(409)
            rows = db.execute(
                """SELECT id,seq,payload FROM shared_updates WHERE doc_id=%s AND seq>%s
                           ORDER BY seq LIMIT %s""",
                (doc, after, limit),
            ).fetchall()
        cursor = rows[-1][1] if rows else after
        return {
            "role": role,
            "updates": [
                {"id": str(key), "seq": seq, "data": base64.b64encode(payload).decode()}
                for key, seq, payload in rows
            ],
            "next": cursor,
            "has_more": cursor < head,
        }

    return app


if __name__ == "__main__":
    app = create_app()
    initialize(os.environ["SHARED_DATABASE_URL"])
    app.extensions["clipboard_storage"].start_collector(os.environ["SHARED_DATABASE_URL"])
    serve(
        app,
        host=os.environ.get("SHARED_HOST", "127.0.0.1"),
        port=int(os.environ.get("SHARED_PORT", "18370")),
        max_request_body_size=MAX_FILE_SIZE + 1,
        max_request_header_size=32768,
    )
