import concurrent.futures
import threading
from unittest.mock import Mock, patch
from uuid import uuid4

import psycopg
from botocore.exceptions import EndpointConnectionError

from test_shared import AuthenticatedAPICase

SLOT = "/v2/clipboard"
ITEM = SLOT + "/item"
FILE = SLOT + "/file"
TOKENS = SLOT + "/token"


class ClipboardFiles(AuthenticatedAPICase):
    def setUp(self):
        self.owner = str(uuid4())
        self.dsn = self.settings["SHARED_DATABASE_URL"]
        self.store = self.app.extensions["clipboard_storage"]
        self.client = Mock()
        self.client.generate_presigned_url.return_value = "https://example.test/signed"
        override = patch.dict(self.store.__dict__, client=self.client)
        override.start()
        self.addCleanup(override.stop)

    def upload(self, name="演示.mp4", data=b"hello", token=None):
        headers = {"Authorization": "Bearer " + token} if token else {}
        return self.call(
            "PUT",
            FILE,
            self.owner,
            query_string={"name": name, "deviceName": "Mac"},
            data=data,
            content_type="video/mp4",
            headers=headers,
        )

    def read(self, path=ITEM, **kw):
        return self.call("GET", path, self.owner, **kw)

    def test_large_upload_uses_bounded_parts_and_cleans_interrupted_parts(self):
        part_size = 5 * 1024 * 1024
        data = b"video" * (8 * 1024 * 1024 // 5 + 1)
        self.assertEqual(self.upload(data=data).status_code, 200)
        args, kwargs = self.client.upload_fileobj.call_args
        key = args[2]
        self.assertEqual(args[1], "files")
        self.assertEqual(kwargs["Config"].multipart_chunksize, part_size)
        self.assertEqual(kwargs["ExtraArgs"]["ContentType"], "video/mp4")
        self.client.put_object.assert_not_called()
        self.call("DELETE", SLOT, self.owner)
        pages = self.client.get_paginator.return_value
        pages.paginate.return_value = [{"Uploads": [
            {"Key": key, "UploadId": "interrupted"},
            {"Key": key + "-other", "UploadId": "unrelated"}
        ]}]
        self.assertEqual(self.store.collect(self.dsn), 1)
        self.client.abort_multipart_upload.assert_called_once_with(
            Bucket="files", Key=key, UploadId="interrupted"
        )

    def test_file_slot_is_private_revision_bound_and_legacy_safe(self):
        binary = bytes(range(256)) * 1400

        def check_upload(**args):
            self.assertEqual(args["Body"].read(), binary)
            self.assertEqual(args["ContentLength"], len(binary))
            self.assertTrue(args["Key"].startswith("lume/clipboard/"))
            self.assertNotIn(self.owner, args["Key"])
            self.assertEqual(args["ContentType"], "video/mp4")
            self.assertEqual(args["Bucket"], "files")

        self.client.put_object.side_effect = check_upload
        token = self.call("POST", TOKENS, self.owner).json["token"]
        result = self.upload(data=binary, token=token)
        self.assertEqual(result.status_code, 200)
        info = result.json
        self.assertEqual(
            (
                info["kind"],
                info["name"],
                info["size"],
                info["deviceName"],
                info["mimeType"],
            ),
            ("file", "演示.mp4", len(binary), "Mac", "video/mp4"),
        )
        self.assertEqual(self.read().json, info)
        self.assertEqual(
            self.read(ITEM, query_string={"since_rev": info["revision"]}).status_code,
            304,
        )
        self.assertEqual(self.read(SLOT).status_code, 204)
        path = FILE + "?revision=" + str(info["revision"])
        link = self.read(path, headers={"Authorization": "Bearer " + token})
        self.assertEqual(link.json, {"url": "https://example.test/signed"})
        self.assertEqual(link.headers["Cache-Control"], "no-store")
        self.assertEqual(self.call("GET", path, "another").status_code, 404)
        self.assertEqual(self.read(FILE).status_code, 400)
        self.assertEqual(self.read(FILE + "?revision=0").status_code, 400)
        self.call("PUT", SLOT, self.owner, json={"content": "text"})
        self.assertEqual(self.read().json["kind"], "text")
        self.assertEqual(self.read(SLOT).json["content"], "text")
        self.assertEqual(self.read(path).status_code, 409)
        self.assertEqual(self.store.collect(self.dsn), 1)
        self.client.delete_object.assert_called_once_with(
            Bucket="files", Key=self.client.put_object.call_args.kwargs["Key"]
        )
        self.client.head_object.assert_not_called()

    def test_upload_failure_or_invalid_request_preserves_slot(self):
        self.call("PUT", SLOT, self.owner, json={"content": "keep"})
        for name in ("", "x\r\n", "../test.jpg", "a\\b", "x" * 256):
            self.assertEqual(self.upload(name=name).status_code, 400)
        self.assertEqual(
            self.call(
                "PUT",
                FILE + "?name=x",
                self.owner,
                data=b"a",
                content_type="abc nonsense",
            ).status_code,
            400,
        )
        with patch("clipboard.MAX_FILE_SIZE", 4):
            self.assertEqual(self.upload(data=b"12345").status_code, 413)
            self.assertEqual(self.upload(data=b"").status_code, 200)
        self.call("PUT", SLOT, self.owner, json={"content": "keep"})
        self.client.put_object.side_effect = EndpointConnectionError(
            endpoint_url="https://invalid.test"
        )
        self.assertEqual(self.upload().status_code, 503)
        self.assertEqual(self.read(SLOT).json["content"], "keep")

    def test_exact_file_limit_with_terminated_stream(self):
        with patch("clipboard.MAX_FILE_SIZE", 4):
            for data, expected in [(b"1234", 200), (b"12345", 413)]:
                response = self.call(
                    "PUT",
                    FILE + "?name=fixture.bin",
                    self.owner,
                    data=data,
                    content_type="application/octet-stream",
                    environ_overrides={
                        "wsgi.input_terminated": True,
                        "CONTENT_LENGTH": "",
                    },
                )
                self.assertEqual(response.status_code, expected)
        self.assertEqual(self.read().json["size"], 4)
        self.call("DELETE", SLOT, self.owner)
        self.store.collect(self.dsn)

    def test_expiry_clear_and_failed_cleanup_retry(self):
        self.store.collect(self.dsn)
        info = self.upload().json
        with psycopg.connect(self.dsn) as db:
            db.execute(
                "UPDATE lume_clipboard SET expires_at=now() WHERE owner_sub=%s",
                (self.owner,),
            )
        self.assertEqual(self.read().status_code, 204)
        self.assertEqual(
            self.read(FILE + "?revision=" + str(info["revision"])).status_code, 404
        )
        self.client.delete_object.side_effect = EndpointConnectionError(
            endpoint_url="https://invalid.test"
        )
        self.store.collect(self.dsn)
        self.client.delete_object.side_effect = None
        with psycopg.connect(self.dsn) as db:
            db.execute("UPDATE lume_clipboard_objects SET collect_after=now()")
        self.assertGreaterEqual(self.store.collect(self.dsn), 1)
        self.assertEqual(self.upload(data=b"").json["size"], 0)
        self.assertEqual(self.call("DELETE", SLOT, self.owner).status_code, 204)
        self.assertEqual(self.store.collect(self.dsn), 1)

    def test_revocation_during_upload_cannot_replace_slot(self):
        started, finish = threading.Event(), threading.Event()

        def wait_upload(**kwargs):
            started.set()
            self.assertTrue(finish.wait(8))

        self.client.put_object.side_effect = wait_upload
        token = self.call("POST", TOKENS, self.owner).json["token"]
        with concurrent.futures.ThreadPoolExecutor(1) as pool:
            pending = pool.submit(self.upload, token=token)
            try:
                self.assertTrue(started.wait(5))
                self.call("DELETE", TOKENS, self.owner)
                self.assertEqual(self.store.collect(self.dsn), 0)
            finally:
                finish.set()
            self.assertEqual(pending.result().status_code, 401)
        self.assertEqual(self.read().status_code, 204)
