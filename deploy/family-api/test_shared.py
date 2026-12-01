import base64
import concurrent.futures
import json
import os
from pathlib import Path
import ssl
import subprocess
import tempfile
import threading
import time
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs
from uuid import uuid4

import jwt
import psycopg
from cryptography.hazmat.primitives.asymmetric import rsa

from shared import create_app, initialize


class FixtureIdP(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def reply(self, value):
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(json.dumps(value).encode())

    def do_GET(self):
        if self.path == "/users":
            authorization = self.headers["Authorization"].removeprefix("Bearer ")
            claims = self.server.tokens.get(authorization)
            if claims is None:
                claims = jwt.decode(authorization, options={"verify_signature": False})
            subject = claims["sub"]
            self.reply(self.server.profiles.get(subject, {"id": subject}))
            return
        assert self.path == "/jwks"
        self.reply({"keys": [self.server.jwk]})

    def do_POST(self):
        assert self.path == "/connect/introspect"
        assert (
            self.headers["Authorization"]
            == "Basic " + base64.b64encode(b"notesnook:test-resource-secret").decode()
        )
        values = parse_qs(self.rfile.read(int(self.headers["Content-Length"])).decode())
        self.reply(self.server.tokens.get(values["token"][0], {"active": False}))


class AuthenticatedAPICase(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.work = tempfile.TemporaryDirectory()
        cls.addClassCleanup(cls.work.cleanup)
        cert = Path(cls.work.name) / "cert.pem"
        key = Path(cls.work.name) / "key.pem"
        subprocess.run(
            [
                "openssl",
                "req",
                "-x509",
                "-nodes",
                "-newkey",
                "rsa:2048",
                "-days",
                "1",
                "-subj",
                "/CN=localhost",
                "-addext",
                "subjectAltName=DNS:localhost",
                "-keyout",
                key,
                "-out",
                cert,
            ],
            check=True,
            capture_output=True,
        )
        server = ThreadingHTTPServer(("127.0.0.1", 0), FixtureIdP)
        cls.addClassCleanup(server.server_close)
        tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        tls.load_cert_chain(cert, key)
        server.socket = tls.wrap_socket(server.socket, server_side=True)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        cls.addClassCleanup(server.shutdown)
        origin = f"https://localhost:{server.server_port}"
        cls.issuer = "http://identity-server:8264"
        cls.settings = {
            "SHARED_DATABASE_URL": os.environ["SHARED_TEST_DB"],
            "SHARED_AUTH_MODE": "jwt",
            "SHARED_ISSUER": cls.issuer,
            "SHARED_JWKS_URL": origin + "/jwks",
            "SHARED_CA_FILE": str(cert),
            "SHARED_USER_URL": origin + "/users",
            "SHARED_INTROSPECTION_URL": origin + "/connect/introspect",
            "SHARED_RESOURCE_SECRET": "test-resource-secret",
        }
        cls.secret = rsa.generate_private_key(public_exponent=65537, key_size=2048)
        server.jwk = dict(
            json.loads(jwt.algorithms.RSAAlgorithm.to_jwk(cls.secret.public_key())),
            kid="suite",
            alg="RS256",
            use="sig",
        )
        cls.tokens = server.tokens = {}
        cls.profiles = server.profiles = {}
        initialize(cls.settings["SHARED_DATABASE_URL"])
        cls.app = create_app(cls.settings)

    def claims(self, user, **fields):
        now = int(time.time())
        return {
            "sub": user,
            "exp": now + 300,
            "iat": now,
            "iss": self.issuer,
            "aud": "notesnook",
            "scope": "notesnook.sync",
            "client_id": "notesnook",
            **fields,
        }

    def token(self, user, **fields):
        return jwt.encode(
            self.claims(user, **fields),
            self.secret,
            algorithm="RS256",
            headers={"kid": "suite"},
        )

    def call(self, method, path, user="owner", app=None, **params):
        headers = {
            "Authorization": "Bearer " + self.token(user),
            **params.pop("headers", {}),
        }
        with (app or self.app).test_client() as client:
            return client.open(path, method=method, headers=headers, **params)


class SharedNotes(AuthenticatedAPICase):
    def document(self):
        path = "/v1/documents/" + str(uuid4())
        self.assertEqual(self.call("PUT", path).status_code, 201)
        return path

    def update(self, path, key, data, user="owner"):
        return self.call(
            "PUT",
            f"{path}/updates/{key}",
            user,
            data=data,
            content_type="application/octet-stream",
        )

    def share_identities(self):
        def register():
            username = "test-" + uuid4().hex[:12]
            subject = str(uuid4())
            self.profiles[subject] = {
                "id": subject,
                "email": username + "@accounts.lume.objchen.cn",
            }
            result = self.call(
                "PUT",
                "/v2/shares/identity",
                subject,
                json={"publicKey": "key-" + username, "username": "forged"},
            )
            self.assertEqual(result.status_code, 200)
            self.assertEqual(result.json["subject"], subject)
            return subject, username

        return register(), register()

    def test_editing_status_is_ephemeral_and_member_only(self):
        (owner, username), (member, recipient) = self.share_identities()
        outsider = str(uuid4())
        path = "/v2/shares/" + str(uuid4())
        entry = path + "/entries/note-id"
        editing = entry + "/editing"
        membership = path + "/members/" + recipient
        self.assertEqual(self.call("PUT", path, owner, json={
            "kind": "note", "sourceId": "note-id", "key": "key"
        }).status_code, 201)
        self.assertEqual(self.call("PUT", entry, owner, json={
            "revision": 0, "cipher": "opaque"
        }).status_code, 201)
        self.assertEqual(self.call("PUT", membership, owner, json={"key": "key"}).status_code, 204)

        def statuses(subject):
            return self.call("GET", "/v2/shares", subject).json["editing"]

        self.assertEqual(self.call("PUT", editing, outsider).status_code, 404)
        self.assertEqual(self.call("PUT", path + "/entries/other/editing", owner).status_code, 404)
        self.assertEqual(self.call("PUT", editing, owner, json={"username": "forged"}).status_code, 204)
        self.assertEqual(statuses(owner), [])
        self.assertEqual(statuses(outsider), [])
        self.assertEqual(statuses(member), [{
            "shareId": path.rsplit("/", 1)[1], "entryId": "note-id", "usernames": [username]
        }])
        self.assertEqual(self.call("PUT", editing, member).status_code, 204)
        self.assertEqual(statuses(owner)[0]["usernames"], [recipient])
        self.assertEqual(self.call("DELETE", membership, owner).status_code, 204)
        self.assertEqual(statuses(owner), [])
        self.assertEqual(statuses(member), [])
        with psycopg.connect(self.settings["SHARED_DATABASE_URL"]) as db:
            db.execute("UPDATE lume_share_editing SET expires_at = statement_timestamp() - INTERVAL '1 second'")
        self.assertEqual(self.call("PUT", membership, owner, json={"key": "key"}).status_code, 204)
        self.assertEqual(statuses(member), [])
        self.assertEqual(self.call("PUT", entry + "/updates/" + str(uuid4()), owner, json={"cipher": "update"}).status_code, 201)
        self.assertEqual(statuses(member), [])

    def test_integrated_sharing_member_revision_and_privacy(self):
        (owner, username), (member, recipient) = self.share_identities()
        outsider = str(uuid4())
        path = "/v2/shares/" + str(uuid4())
        entry = path + "/entries/note-id"
        membership = path + "/members/" + recipient.upper()
        self.assertEqual(
            self.call("GET", "/v2/shares/identity/forged", owner).status_code, 404
        )
        self.assertEqual(
            self.call("GET", "/v2/shares/identity/" + username, member).json,
            {"subject": owner, "publicKey": "key-" + username},
        )
        self.assertEqual(
            self.call(
                "PUT", "/v2/shares/identity", owner, json={"publicKey": "different"}
            ).status_code,
            409,
        )
        initial = {"kind": "note", "sourceId": "note-id", "key": "owner-wrapped-key"}
        self.assertEqual(self.call("PUT", path, owner, json=initial).status_code, 201)
        self.assertEqual(self.call("PUT", path, owner, json=initial).status_code, 200)
        self.assertEqual(
            self.call(
                "PUT", path, owner, json={**initial, "key": "different"}
            ).status_code,
            409,
        )
        self.assertEqual(
            self.call(
                "PUT", membership, owner, json={"key": "wrapped-key"}
            ).status_code,
            409,
        )
        self.assertEqual(
            self.call(
                "PUT", entry, owner, json={"revision": 0, "cipher": "opaque"}
            ).json["revision"],
            1,
        )
        self.assertEqual(
            self.call(
                "PUT", membership, owner, json={"key": "wrapped-key"}
            ).status_code,
            204,
        )
        self.assertEqual(self.call("GET", "/v2/shares", outsider).json["shares"], [])
        self.assertEqual(self.call("GET", entry, outsider).status_code, 404)
        shares = self.call("GET", "/v2/shares", member).json["shares"]
        self.assertEqual(len(shares), 1)
        self.assertEqual(shares[0]["key"], "wrapped-key")
        self.assertEqual(shares[0]["role"], "editor")
        self.assertEqual(shares[0]["members"], [])
        owner_shares = self.call("GET", "/v2/shares", owner).json["shares"]
        self.assertEqual(owner_shares[0]["role"], "owner")
        self.assertEqual(owner_shares[0]["members"], [recipient])
        self.assertEqual(
            shares[0]["entries"], [{"id": "note-id", "revision": 1, "head": 0}]
        )
        self.assertEqual(self.call("DELETE", membership, member).status_code, 403)
        self.assertEqual(self.call("GET", entry, member).json["cipher"], "opaque")
        self.assertEqual(self.call("DELETE", membership, owner).status_code, 204)
        self.assertEqual(self.call("GET", entry, member).status_code, 404)
        self.assertEqual(self.call("GET", "/v2/shares", member).json["shares"], [])

    def test_integrated_sharing_parallel_updates_replay_and_cas(self):
        (owner, _), (member, recipient) = self.share_identities()
        path = "/v2/shares/" + str(uuid4())
        entry = path + "/entries/doc"
        self.assertEqual(
            self.call(
                "PUT",
                path,
                owner,
                json={"kind": "notebook", "sourceId": "root", "key": "wrapped"},
            ).status_code,
            201,
        )
        self.assertEqual(
            self.call(
                "PUT", entry, owner, json={"revision": 0, "cipher": "seed"}
            ).status_code,
            201,
        )
        self.assertEqual(
            self.call(
                "PUT",
                path + "/members/" + recipient,
                owner,
                json={"key": "other-wrapped"},
            ).status_code,
            204,
        )
        updates = entry + "/updates"
        credentials = [owner, member] * 3
        retry = updates + "/" + str(uuid4())
        with concurrent.futures.ThreadPoolExecutor(max_workers=6) as pool:
            results = list(
                pool.map(
                    lambda user: self.call(
                        "PUT", entry, user, json={"revision": 1, "cipher": user}
                    ),
                    [owner, member],
                )
            )
            self.assertEqual(sorted(r.status_code for r in results), [200, 409])
            results = list(
                pool.map(
                    lambda user: self.call(
                        "PUT", updates + "/" + str(uuid4()), user, json={"cipher": user}
                    ),
                    credentials,
                )
            )
            self.assertEqual(sorted(r.json["seq"] for r in results), list(range(1, 7)))
            results = list(
                pool.map(
                    lambda _: self.call("PUT", retry, member, json={"cipher": "same"}),
                    range(6),
                )
            )
            self.assertEqual(sorted(r.status_code for r in results), [200] * 5 + [201])
        self.assertEqual(
            self.call("PUT", retry, owner, json={"cipher": "same"}).status_code, 409
        )
        self.assertEqual(
            self.call("PUT", retry, member, json={"cipher": "other"}).status_code, 409
        )
        page = self.call("GET", updates + "?after=3&limit=2", member).json
        self.assertEqual([update["seq"] for update in page["updates"]], [4, 5])
        self.assertEqual(page["next"], 5)
        self.assertTrue(page["has_more"])
        self.assertEqual(
            self.call("GET", updates + "?after=8", member).status_code, 409
        )
        self.assertEqual(self.call("GET", entry, owner).json["head"], 7)
        self.assertEqual(
            self.call("PUT", entry, owner, json={"revision": 2, "cipher": "different seed"}).status_code,
            409,
        )

    def test_integrated_sharing_refuses_unverified_username(self):
        subject = str(uuid4())
        self.profiles[subject] = {
            "id": "other",
            "email": "owner@accounts.lume.objchen.cn",
        }
        self.assertEqual(
            self.call(
                "PUT", "/v2/shares/identity", subject, json={"publicKey": "any"}
            ).status_code,
            403,
        )
        self.profiles[subject] = {"id": subject, "email": "owner@example.org"}
        self.assertEqual(
            self.call(
                "PUT", "/v2/shares/identity", subject, json={"publicKey": "any"}
            ).status_code,
            403,
        )

    def test_integrated_sharing_uses_the_reference_token_for_profile_lookup(self):
        subject = str(uuid4())
        username = "profile-" + uuid4().hex[:12]
        self.profiles[subject] = {
            "id": subject,
            "email": username.upper() + "@accounts.lume.objchen.cn",
        }
        app = create_app(dict(self.settings, SHARED_AUTH_MODE="reference"))
        reference = uuid4().hex
        self.tokens[reference] = dict(self.claims(subject), active=True)
        headers = {"Authorization": "Bearer " + reference, "X-User-ID": "owner"}
        with app.test_client() as client:
            response = client.put(
                "/v2/shares/identity", headers=headers, json={"publicKey": "test-key"}
            )
            self.assertEqual(response.status_code, 200)
            lookup = client.get(f"/v2/shares/identity/{username}", headers=headers)
            self.assertEqual(lookup.json, {"subject": subject, "publicKey": "test-key"})
            self.tokens[reference]["active"] = False
            self.assertEqual(client.get("/v2/shares", headers=headers).status_code, 401)

    def test_roles_revocation_and_private_listing(self):
        doc = self.document()
        self.assertEqual(self.call("PUT", doc).status_code, 200)
        self.assertEqual(self.call("PUT", doc, "outsider").status_code, 404)
        self.assertEqual(
            self.call("GET", doc + "/updates", "outsider").status_code, 404
        )
        self.assertEqual(
            self.call("GET", "/v1/documents", "outsider").json["documents"], []
        )
        for user, role in [("writer", "editor"), ("reader", "viewer")]:
            self.assertEqual(
                self.call(
                    "PUT", doc + "/members/" + user, json={"role": role}
                ).status_code,
                204,
            )
        self.assertEqual(
            self.call(
                "PUT", doc + "/members/owner", json={"role": "viewer"}
            ).status_code,
            409,
        )
        self.assertEqual(
            self.call(
                "PUT", doc + "/members/new", "writer", json={"role": "editor"}
            ).status_code,
            403,
        )
        self.assertEqual(
            self.update(doc, uuid4(), b"private", "reader").status_code, 403
        )
        update_id = uuid4()
        self.assertEqual(
            self.update(doc, update_id, b"private", "writer").status_code, 201
        )
        self.assertEqual(
            self.call("GET", doc + "/updates", "reader").json["updates"][0]["data"],
            "cHJpdmF0ZQ==",
        )
        self.assertEqual(self.call("DELETE", doc + "/members/writer").status_code, 204)
        self.assertEqual(
            self.update(doc, update_id, b"private", "writer").status_code, 404
        )
        self.assertEqual(self.call("GET", doc + "/updates", "writer").status_code, 404)

    def test_concurrent_order_replay_and_reconnect(self):
        doc = self.document()
        repeated = uuid4()
        with concurrent.futures.ThreadPoolExecutor(max_workers=8) as pool:
            copies = list(
                pool.map(lambda i: self.update(doc, repeated, b"\0\xffsame"), range(8))
            )
            batch = list(
                pool.map(
                    lambda i: self.update(doc, uuid4(), i.to_bytes(2, "big")), range(12)
                )
            )
        self.assertEqual(sorted(r.status_code for r in copies), [200] * 7 + [201])
        self.assertEqual({r.json["seq"] for r in copies}, {1})
        self.assertEqual(sorted(r.json["seq"] for r in batch), list(range(2, 14)))
        self.assertEqual(self.update(doc, repeated, b"different").status_code, 409)
        self.assertEqual(self.update(doc, uuid4(), b"").status_code, 400)
        self.assertEqual(
            self.update(doc, uuid4(), b"x" * (256 * 1024 + 1)).status_code, 413
        )
        cursor = 0
        seen = []
        reopened = create_app(self.settings)
        while True:
            page = self.call(
                "GET", f"{doc}/updates?after={cursor}&limit=4", app=reopened
            ).json
            seen.extend(page["updates"])
            cursor = page["next"]
            if not page["has_more"]:
                break
        self.assertEqual([op["seq"] for op in seen], list(range(1, 14)))
        self.assertEqual(base64.b64decode(seen[0]["data"]), b"\0\xffsame")
        self.assertEqual(
            self.call("GET", f"{doc}/updates?after={cursor}").json["updates"], []
        )
        self.assertEqual(self.call("GET", f"{doc}/updates?after=50").status_code, 409)

    def test_validated_identity_only(self):
        path = "/v1/documents"
        with self.app.test_client() as client:
            self.assertEqual(
                client.get(path, headers={"X-User-ID": "owner"}).status_code, 401
            )
            for changes in [
                {"exp": 1},
                {"aud": "other"},
                {"iss": "other"},
                {"scope": "mfa"},
                {"sub": ""},
            ]:
                user = changes.pop("sub", "owner")
                response = client.get(
                    path,
                    headers={"Authorization": "Bearer " + self.token(user, **changes)},
                )
                self.assertEqual(response.status_code, 401)
            other_key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
            wrong = jwt.encode(
                self.claims("owner"),
                other_key,
                algorithm="RS256",
                headers={"kid": "suite"},
            )
            self.assertEqual(
                client.get(
                    path, headers={"Authorization": "Bearer " + wrong}
                ).status_code,
                401,
            )
        with self.app.test_client() as client:
            forged_headers = {
                "Authorization": "Bearer " + self.token("reader"),
                "X-User-ID": "owner",
            }
            doc = self.document()
            self.assertEqual(
                client.get(doc + "/updates", headers=forged_headers).status_code, 404
            )
        introspect = create_app(dict(self.settings, SHARED_AUTH_MODE="reference"))
        reference = uuid4().hex
        self.tokens[reference] = dict(self.claims("owner"), active=True)
        with introspect.test_client() as client:
            headers = {"Authorization": "Bearer " + reference}
            self.assertEqual(client.get(path, headers=headers).status_code, 200)
            self.tokens[reference]["active"] = False
            self.assertEqual(client.get(path, headers=headers).status_code, 401)
