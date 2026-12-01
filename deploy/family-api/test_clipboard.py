import concurrent.futures
import hashlib
from datetime import datetime
from uuid import uuid4

import psycopg

from test_shared import AuthenticatedAPICase

SLOT = "/v2/clipboard"
TOKENS = SLOT + "/token"


class Clipboard(AuthenticatedAPICase):
    def setUp(self):
        self.owner = str(uuid4())

    def api(self, method, path=SLOT, token=None, **kw):
        headers = kw.pop("headers", {})
        if token:
            headers["Authorization"] = "Bearer " + token
        response = self.call(method, path, self.owner, headers=headers, **kw)
        self.assertEqual(response.headers["Cache-Control"], "no-store")
        return response

    def test_scoped_credentials_rotation_and_revocation(self):
        result = self.api("POST", TOKENS, headers={"If-None-Match": "*"})
        self.assertEqual(result.status_code, 200)
        token = result.json["token"]
        self.assertRegex(token, r"^lcb_[\w-]{43}$")
        with psycopg.connect(self.settings["SHARED_DATABASE_URL"]) as db:
            (digest,) = db.execute(
                "SELECT token_hash FROM lume_clipboard_tokens WHERE owner_sub=%s",
                (self.owner,),
            ).fetchone()
        self.assertEqual(digest, hashlib.sha256(token.encode()).hexdigest())
        self.assertEqual(
            self.api("POST", TOKENS, headers={"If-None-Match": "*"}).status_code, 412
        )
        self.assertEqual(
            self.api("HEAD", TOKENS, headers={"X-Clipboard-Token": token}).status_code,
            204,
        )
        self.assertEqual(
            self.call(
                "HEAD", TOKENS, "other", headers={"X-Clipboard-Token": token}
            ).status_code,
            403,
        )
        for method, path in [
            ("POST", TOKENS),
            ("DELETE", TOKENS),
            ("GET", "/v2/shares"),
            ("GET", "/v1/documents"),
        ]:
            self.assertEqual(self.api(method, path, token).status_code, 401)
        self.assertEqual(
            self.api("PUT", token=token, json={"content": "hello"}).status_code, 200
        )
        self.assertEqual(self.call("GET", SLOT, "other").status_code, 204)
        self.assertEqual(self.call("DELETE", SLOT, "other").status_code, 204)
        self.assertEqual(self.api("GET").json["content"], "hello")
        replacement = self.api("POST", TOKENS).json["token"]
        self.assertEqual(self.api("GET", token=token).status_code, 401)
        self.assertEqual(self.api("GET", token=replacement).status_code, 200)
        self.assertEqual(self.api("DELETE", TOKENS).status_code, 204)
        self.assertEqual(self.api("DELETE", token=replacement).status_code, 401)

    def test_single_slot_conditional_reads_expiry_and_clear(self):
        self.assertEqual(self.api("GET").status_code, 204)
        result = self.api("PUT", json={"content": "一\n二", "deviceName": "iPhone"})
        self.assertEqual(result.status_code, 200)
        rev = result.json["revision"]
        duration = datetime.fromisoformat(
            result.json["expiresAt"]
        ) - datetime.fromisoformat(result.json["updatedAt"])
        self.assertEqual(duration.total_seconds(), 86400)
        read = self.api("GET")
        self.assertEqual(
            read.json, dict(result.json, content="一\n二", deviceName="iPhone")
        )
        self.assertEqual(read.headers["ETag"], f'"{rev}"')
        self.assertEqual(self.api("GET", SLOT + f"?since_rev={rev}").status_code, 304)
        self.assertEqual(
            self.api(
                "GET", headers={"If-None-Match": read.headers["ETag"]}
            ).status_code,
            304,
        )
        with psycopg.connect(self.settings["SHARED_DATABASE_URL"]) as db:
            db.execute(
                "UPDATE lume_clipboard SET expires_at=now() WHERE owner_sub=%s",
                (self.owner,),
            )
        self.assertEqual(self.api("GET", SLOT + f"?since_rev={rev}").status_code, 204)
        self.assertIsNone(
            self.api("PUT", json={"content": "永久", "ttlSeconds": None}).json[
                "expiresAt"
            ]
        )
        self.assertEqual(self.api("DELETE").status_code, 204)
        self.assertEqual(self.api("GET").status_code, 204)
        self.api("PUT", json={"content": "新内容", "ttlSeconds": 60})
        self.assertGreater(
            self.api("GET", SLOT + f"?since_rev={rev}").json["revision"], rev
        )

    def test_content_validation_preserves_old_value(self):
        sample = "\x01" * 65536
        self.assertEqual(self.api("PUT", json={"content": sample}).status_code, 200)
        for body in [
            [],
            {},
            {"content": ""},
            {"content": None},
            {"content": "x\x00"},
            {"content": "x" * 65537},
            {"content": "😀" * 16385},
            {"content": "\ud800"},
            {"content": "ok", "deviceName": "界" * 43},
            {"content": "ok", "deviceName": None},
            *(
                {"content": "ok", "ttlSeconds": ttl}
                for ttl in [False, 0, -1, 2.5, "5", 10**18]
            ),
        ]:
            self.assertEqual(self.api("PUT", json=body).status_code, 400)
        self.assertEqual(self.api("GET").json["content"], sample)
        self.assertEqual(self.api("GET", SLOT + "?since_rev=abc").status_code, 400)

    def test_concurrent_writes_have_distinct_revisions(self):
        def write(i):
            return self.api("PUT", json={"content": str(i)}).json["revision"]

        with concurrent.futures.ThreadPoolExecutor(4) as pool:
            revisions = list(pool.map(write, range(12)))
        self.assertEqual(len(set(revisions)), 12)
        self.assertEqual(self.api("GET").json["revision"], max(revisions))

    def test_concurrent_first_use_keeps_winning_devices_token(self):
        def enable(_):
            return self.api("POST", TOKENS, headers={"If-None-Match": "*"})

        with concurrent.futures.ThreadPoolExecutor(4) as pool:
            results = list(pool.map(enable, range(4)))
        self.assertEqual(sorted(r.status_code for r in results), [200, 412, 412, 412])
        token = next(r.json["token"] for r in results if r.status_code == 200)
        self.assertEqual(self.api("GET", token=token).status_code, 204)

    def test_reference_login_and_token_have_the_same_owner(self):
        from shared import create_app

        app = create_app(dict(self.settings, SHARED_AUTH_MODE="reference"))
        access = "reference-" + uuid4().hex
        self.tokens[access] = dict(self.claims(self.owner), active=True)
        with app.test_client() as client:
            headers = {"Authorization": "Bearer " + access}
            response = client.post(TOKENS, headers=headers)
            self.assertEqual(response.status_code, 200)
            short_headers = {"Authorization": "Bearer " + response.json["token"]}
            self.assertEqual(
                client.put(
                    SLOT, json={"content": "引用令牌"}, headers=short_headers
                ).status_code,
                200,
            )
            self.assertEqual(
                client.get(SLOT, headers=headers).json["content"], "引用令牌"
            )
            # The independently revocable credential continues to work when the login expires.
            self.tokens[access]["active"] = False
            self.assertEqual(client.get(SLOT, headers=headers).status_code, 401)
            self.assertEqual(client.get(SLOT, headers=short_headers).status_code, 200)
