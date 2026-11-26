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


class SharedNotes(unittest.TestCase):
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
