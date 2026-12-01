import io
import json
import time
import unittest
from unittest.mock import patch

from shared import create_app


class ModelGatewayTest(unittest.TestCase):
    def setUp(self):
        self.model = "codex/gpt-6.2-sol"
        self.path = "/v2/models/lume-magpie/chat/completions"
        self.headers = {"Authorization": "Bearer fixture-account-token"}
        self.body = {"model": self.model, "messages": [
            {"role": "system", "content": "Answer briefly."},
            {"role": "user", "content": "Hello"},
        ]}
        config = {
            "SHARED_DATABASE_URL": "postgresql://unused", "SHARED_ISSUER": "test",
            "SHARED_INTROSPECTION_URL": "https://identity.example/introspect",
            "SHARED_RESOURCE_SECRET": "fixture", "LUME_MAGPIE_KEY": "fixture-model-key",
        }
        opener = self.enterContext(patch("model_gateway.build_opener"))
        self.upstream = opener.return_value.open
        self.client = create_app(config).test_client()
        self.enterContext(patch("identity.Identity.reference_claims", return_value={
            "iss": "test", "sub": "test-owner", "scope": "notesnook.sync",
            "aud": "notesnook", "exp": time.time() + 60,
        }))

    def test_credentials_are_scoped(self):
        for headers in ({}, {"Authorization": "Bearer lcb_" + "a" * 43}):
            self.assertEqual(self.client.post(self.path, json=self.body, headers=headers).status_code, 401)
        self.upstream.assert_not_called()

    def test_authenticated_generation_and_model_list(self):
        listing = self.client.get("/v2/models/lume-magpie/models", headers=self.headers)
        self.assertEqual(listing.json, {"data": [{"id": self.model}]})
        self.upstream.return_value = io.BytesIO(b'{"choices":[{"message":{"content":"OK"}}]}')
        reply = self.client.post(self.path, json=self.body, headers=self.headers)
        self.assertEqual(reply.status_code, 200)
        upstream = self.upstream.call_args.args[0]
        self.assertEqual(upstream.full_url, "https://magpie.objchen.cn/v1/chat/completions")
        self.assertEqual(upstream.get_header("Authorization"), "Bearer fixture-model-key")
        self.assertEqual(json.loads(upstream.data)["model"], self.model)

    def test_rejects_other_models_and_remote_images(self):
        body = dict(self.body, model="another-model")
        self.assertEqual(self.client.post(self.path, json=body, headers=self.headers).status_code, 400)
        self.body["messages"][1]["content"] = [
            {"type": "text", "text": "describe"},
            {"type": "image_url", "image_url": {"url": "https://example.com/img.png"}},
        ]
        self.assertEqual(self.client.post(self.path, json=self.body, headers=self.headers).status_code, 400)
        self.upstream.assert_not_called()


if __name__ == "__main__":
    unittest.main()
