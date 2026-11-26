"""Start a disposable Notesnook identity + sync stack and test its real reference tokens."""

import json
import os
from pathlib import Path
import secrets
import ssl
import subprocess
import sys
import tempfile
import threading
import time
from urllib.parse import urlencode
from urllib.request import HTTPSHandler, ProxyHandler, build_opener
from uuid import uuid4

from waitress import create_server, wasyncore
from shared import create_app, initialize

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "verification"))
from documentdb import prepare, PORT


def check(directory):
    # Reuse the isolated Docker + CA setup, without reading any live accounts or web assets.
    seed = directory / "seed"
    seed.mkdir()
    (seed / "index.html").write_text("")
    prepare(directory, seed)
    project = "nn-share-identity-" + secrets.token_hex(4)
    compose = [
        "docker",
        "compose",
        "-p",
        project,
        "--env-file",
        str(directory / "backend.env"),
        "-f",
        str(directory / "stack.json"),
    ]
    gateway = None
    try:
        subprocess.run(
            compose
            + [
                "up",
                "-d",
                "--wait",
                "--wait-timeout",
                "120",
                "--pull",
                "never",
                "notesnook-server",
            ],
            check=True,
        )
        gateway = subprocess.Popen(
            [
                "/opt/homebrew/bin/nginx",
                "-p",
                str(directory) + "/",
                "-e",
                "stderr",
                "-c",
                "nginx.conf",
            ]
        )
        ca = directory / "tls/root.pem"
        http = build_opener(
            ProxyHandler({}),
            HTTPSHandler(context=ssl.create_default_context(cafile=str(ca))),
        )
        identity = f"https://localhost:{PORT + 1}"
        for _ in range(40):
            if gateway.poll() is not None:
                raise RuntimeError("Isolated gateway failed to start")
            try:
                with http.open(
                    identity + "/.well-known/openid-configuration", timeout=4
                ) as r:
                    issuer = json.load(r)["issuer"]
                break
            except OSError:
                time.sleep(0.2)
        else:
            raise RuntimeError("Isolated identity endpoint unavailable")
        env = dict(
            line.split("=", 1)
            for line in (directory / "backend.env").read_text().splitlines()
        )
        config = {
            "SHARED_DATABASE_URL": os.environ["SHARED_TEST_DB"],
            "SHARED_ISSUER": issuer,
            "SHARED_CA_FILE": str(ca),
            "SHARED_INTROSPECTION_URL": identity + "/connect/introspect",
            "SHARED_RESOURCE_SECRET": env["NOTESNOOK_API_SECRET"],
        }
        initialize(config["SHARED_DATABASE_URL"])
        app = create_app(config)

        def new_account():
            form = {
                "client_id": "notesnook",
                "email": secrets.token_hex(8) + "@example.test",
                "password": secrets.token_hex(32),
            }
            with http.open(
                f"https://localhost:{PORT + 2}/users",
                urlencode(form).encode(),
                timeout=12,
            ) as resp:
                created = json.load(resp)
            return created["user_id"], {
                "Authorization": "Bearer " + created["access_token"]
            }

        _, owner = new_account()
        member_sub, member = new_account()
        doc = "/v1/documents/" + str(uuid4())
        op = doc + "/updates/" + str(uuid4())
        with app.test_client() as client:
            assert client.put(doc, headers=owner).status_code == 201, (
                "Creation with official access token failed"
            )
            assert client.get(doc + "/updates", headers=member).status_code == 404
            assert (
                client.put(
                    doc + "/members/" + member_sub,
                    json={"role": "editor"},
                    headers=owner,
                ).status_code
                == 204
            )
            assert (
                client.put(
                    op,
                    data=b"\0private\xff",
                    content_type="application/octet-stream",
                    headers=member,
                ).status_code
                == 201
            )
            assert (
                client.get(doc + "/updates", headers=owner).json["updates"][0]["data"]
                == "AHByaXZhdGX/"
            )
            assert (
                client.delete(doc + "/members/" + member_sub, headers=owner).status_code
                == 204
            )
            assert client.get(doc + "/updates", headers=member).status_code == 404
        channels = {}
        relay = create_server(app, map=channels, host="127.0.0.1", port=0)
        thread = threading.Thread(target=relay.run, daemon=True)
        thread.start()
        try:
            config_for_clients = {
                "origin": f"http://127.0.0.1:{relay.effective_port}",
                "owner": owner["Authorization"],
                "editor": member["Authorization"],
                "memberSub": member_sub,
            }
            subprocess.run(
                ["node", Path(__file__).with_name("test-yjs") / "offline.cjs"],
                input=json.dumps(config_for_clients),
                text=True,
                check=True,
                timeout=45,
            )
        finally:
            # Close sockets on their own event loop, without interrupting select().
            relay.task_dispatcher.shutdown()
            relay.trigger.pull_trigger(lambda: wasyncore.close_all(map=channels))
            thread.join(timeout=5)
            if thread.is_alive():
                raise RuntimeError("The test listener did not stop")
        print(
            "Two actual Notesnook accounts passed sharing, writing, readback and revocation with reference tokens.",
            flush=True,
        )
    finally:
        try:
            if gateway:
                gateway.terminate()
                gateway.wait(timeout=10)
        finally:
            subprocess.run(compose + ["down", "-v", "--timeout", "10"], check=True)


if __name__ == "__main__":
    os.umask(0o077)
    with tempfile.TemporaryDirectory(prefix="nn-share-auth-") as tmp:
        check(Path(tmp))
