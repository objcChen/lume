#!/usr/bin/env python3
"""Unit tests for deploy/site/publish_ota.py."""

from __future__ import annotations

import base64
import hashlib
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

REPO_ROOT = Path(__file__).resolve().parents[2]
SITE_DIR = REPO_ROOT / "deploy/site"
sys.path.insert(0, str(SITE_DIR))

import publish_ota  # noqa: E402


def _generate_ed25519_keypair(tmp_dir: Path) -> tuple[Path, bytes]:
    priv = tmp_dir / "test-ed25519.pem"
    pub = tmp_dir / "test-ed25519.pub.pem"
    subprocess.run(["openssl", "genpkey", "-algorithm", "ED25519", "-out", str(priv)], check=True)
    subprocess.run(["openssl", "pkey", "-in", str(priv), "-pubout", "-out", str(pub)], check=True)
    pub_der = subprocess.check_output(
        ["openssl", "pkey", "-pubin", "-in", str(pub), "-outform", "DER"]
    )
    assert len(pub_der) == 44 and pub_der[:12] == publish_ota.ED25519_SPKI_PREFIX
    return priv, pub_der[12:]


def _write_bundle_zip(
    bundles_dir: Path,
    *,
    scope: str,
    kind: str,
    version_slug: str,
    content: bytes,
) -> tuple[str, str, int]:
    sha = hashlib.sha256(content).hexdigest()
    short = publish_ota.KIND_TO_SHORT[kind]
    filename = f"lume-ota-{scope}-{short}-{version_slug}-{sha[:12]}.zip"
    (bundles_dir / filename).write_bytes(content)
    return filename, sha, len(content)


def _make_signed_bundle(
    *,
    priv_pem: Path,
    scope: str,
    kind: str,
    bundle_id: str,
    version: str,
    filename: str,
    sha: str,
    size: int,
    min_native_build: int | None = 3148858,
    max_native_build: int | None = None,
    min_app_version: str | None = "3.4.16",
    max_app_version: str | None = None,
    native_fingerprint: str | None = "rn82-hbc96-v1",
    hermes_bytecode_version: int | None = 96,
    excluded_paths: list[str] | None = None,
    mandatory: bool = False,
    notes: str = "更新说明",
    rollback_to: str | None = None,
    backend: str = "auto",
) -> dict:
    payload = publish_ota.bundle_signing_payload(
        scope=scope,
        kind=kind,
        bundle_id=bundle_id,
        sha256=sha,
        size=size,
        min_native_build=min_native_build,
        max_native_build=max_native_build,
        hermes_bytecode_version=hermes_bytecode_version,
    )
    sig = publish_ota.sign_ed25519(payload, priv_pem, backend=backend)
    entry = {
        "id": bundle_id,
        "version": version,
        "scope": scope,
        "path": f"/downloads/ota/bundles/{filename}",
        "size": size,
        "sha256": sha,
        "signature": sig,
        "minNativeBuild": min_native_build,
        "maxNativeBuild": max_native_build,
        "minAppVersion": min_app_version,
        "maxAppVersion": max_app_version,
        "nativeFingerprint": native_fingerprint,
        "hermesBytecodeVersion": hermes_bytecode_version,
        "mandatory": mandatory,
        "notes": notes,
        "rollbackTo": rollback_to,
    }
    if excluded_paths is not None:
        entry["excludedPaths"] = excluded_paths
    return entry


def _sign_manifest(manifest: dict, priv_pem: Path, key_id: str = "k1", backend: str = "auto") -> dict:
    sig = publish_ota.sign_ed25519(publish_ota.manifest_signing_payload(manifest), priv_pem, backend=backend)
    return {
        "schemaVersion": 1,
        "keyId": key_id,
        "signature": sig,
        "manifest": manifest,
    }


class TestPublishOta(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory(prefix="lume-ota-py-test-")
        self.tmp = Path(self._tmp.name)
        self.priv_pem, self.raw_pub = _generate_ed25519_keypair(self.tmp)
        self.keys_path = self.tmp / "ota-keys.json"
        self.keys_path.write_text(
            json.dumps({"k1": base64.b64encode(self.raw_pub).decode("ascii")}),
            encoding="utf-8",
        )
        self.ota_dir = self.tmp / "ota"
        self.stage_dir = self.tmp / "stage"
        self.stage_dir.mkdir()

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def test_repo_ota_keys_file_is_valid(self) -> None:
        keys = publish_ota.load_public_keys(SITE_DIR / "ota-keys.json")
        self.assertIn("k1", keys)
        self.assertEqual(
            base64.b64encode(keys["k1"]).decode("ascii"),
            "RPRUOuVGDtnHEAIV8KoFkTgWGfDUx9769GQlFbI7mn8=",
        )

    def test_canonical_json_determinism_and_float_rejection(self) -> None:
        a = {"z": 1, "a": {"c": "中文笔记", "b": [True, None, 0]}}
        b = {"a": {"b": [True, None, 0], "c": "中文笔记"}, "z": 1}
        self.assertEqual(publish_ota.canonical_json(a), publish_ota.canonical_json(b))
        self.assertEqual(
            publish_ota.canonical_json(a),
            '{"a":{"b":[true,null,0],"c":"中文笔记"},"z":1}',
        )
        with self.assertRaises(publish_ota.OtaValidationError):
            publish_ota.canonical_json({"bad": 1.5})

    def test_ed25519_both_backends_interop(self) -> None:
        msg = b"lume-ota-manifest-v1\n{\"channel\":\"stable\",\"revision\":1}"
        sig_openssl = publish_ota.sign_ed25519(msg, self.priv_pem, backend="openssl")
        self.assertTrue(publish_ota.verify_ed25519(msg, sig_openssl, self.raw_pub, backend="openssl"))
        self.assertFalse(publish_ota.verify_ed25519(msg + b"x", sig_openssl, self.raw_pub, backend="openssl"))
        try:
            sig_crypto = publish_ota.sign_ed25519(msg, self.priv_pem, backend="cryptography")
        except ImportError:
            return
        self.assertEqual(sig_openssl, sig_crypto)
        self.assertTrue(publish_ota.verify_ed25519(msg, sig_openssl, self.raw_pub, backend="cryptography"))
        self.assertTrue(publish_ota.verify_ed25519(msg, sig_crypto, self.raw_pub, backend="openssl"))

    def _build_valid_envelope(self, revision: int = 1, version_slug: str = "3.4.16-ota.1", payload: bytes = b"zip-v1") -> tuple[dict, str]:
        rn_name, rn_sha, rn_size = _write_bundle_zip(
            self.stage_dir, scope="android", kind="rnBundle", version_slug=version_slug, content=payload
        )
        ed_name, ed_sha, ed_size = _write_bundle_zip(
            self.stage_dir, scope="mobile", kind="editorBundle", version_slug=version_slug, content=b"editor-" + payload
        )
        desk_name, desk_sha, desk_size = _write_bundle_zip(
            self.stage_dir, scope="desktop", kind="rendererBundle", version_slug=version_slug, content=b"desktop-" + payload
        )
        rn_bundle = _make_signed_bundle(
            priv_pem=self.priv_pem,
            scope="android",
            kind="rnBundle",
            bundle_id=f"android-rn-{version_slug}",
            version=version_slug.replace("-ota.", "+ota."),
            filename=rn_name,
            sha=rn_sha,
            size=rn_size,
            min_native_build=3148858,
            hermes_bytecode_version=96,
        )
        ed_bundle_android = _make_signed_bundle(
            priv_pem=self.priv_pem,
            scope="mobile",
            kind="editorBundle",
            bundle_id=f"mobile-editor-{version_slug}",
            version=version_slug.replace("-ota.", "+ota."),
            filename=ed_name,
            sha=ed_sha,
            size=ed_size,
            min_native_build=3148858,
            native_fingerprint=None,
            hermes_bytecode_version=None,
            excluded_paths=["fonts/", "static/media/"],
        )
        ed_bundle_ios = _make_signed_bundle(
            priv_pem=self.priv_pem,
            scope="mobile",
            kind="editorBundle",
            bundle_id=f"mobile-editor-{version_slug}",
            version=version_slug.replace("-ota.", "+ota."),
            filename=ed_name,
            sha=ed_sha,
            size=ed_size,
            min_native_build=2211,
            native_fingerprint=None,
            hermes_bytecode_version=None,
            excluded_paths=["fonts/", "static/media/"],
        )
        desk_bundle_mac = _make_signed_bundle(
            priv_pem=self.priv_pem,
            scope="desktop",
            kind="rendererBundle",
            bundle_id=f"desktop-renderer-{version_slug}",
            version=version_slug.replace("-ota.", "+ota."),
            filename=desk_name,
            sha=desk_sha,
            size=desk_size,
            min_native_build=241,
            native_fingerprint="electron37-ipc-v1",
            hermes_bytecode_version=None,
        )
        desk_bundle_win = _make_signed_bundle(
            priv_pem=self.priv_pem,
            scope="desktop",
            kind="rendererBundle",
            bundle_id=f"desktop-renderer-{version_slug}",
            version=version_slug.replace("-ota.", "+ota."),
            filename=desk_name,
            sha=desk_sha,
            size=desk_size,
            min_native_build=None,
            native_fingerprint="electron37-ipc-v1",
            hermes_bytecode_version=None,
        )
        manifest = {
            "channel": "stable",
            "revision": revision,
            "publishedAt": "2026-12-10T12:00:00Z",
            "disabledIds": [],
            "platforms": {
                "android": {
                    "nativeRelease": {
                        "version": "3.4.16",
                        "build": 3130,
                        "versionCode": 3148858,
                        "path": "/downloads/releases/Lume-3130-arm64.apk",
                        "size": 78000000,
                        "sha256": "a" * 64,
                    },
                    "rnBundle": rn_bundle,
                    "editorBundle": ed_bundle_android,
                },
                "androidNext": None,
                "ios": {
                    "nativeRelease": None,
                    "rnBundle": None,
                    "editorBundle": ed_bundle_ios,
                },
                "macos": {
                    "nativeRelease": {
                        "version": "3.4.16",
                        "build": 241,
                        "versionCode": 241,
                        "path": "/downloads/releases/Lume-241-macOS-arm64.dmg",
                        "size": 115000000,
                        "sha256": "b" * 64,
                    },
                    "rendererBundle": desk_bundle_mac,
                },
                "windows": {"nativeRelease": None, "rendererBundle": desk_bundle_win},
                "linux": None,
            },
        }
        return _sign_manifest(manifest, self.priv_pem), rn_name

    def test_publish_monotonicity_idempotency_and_immutability(self) -> None:
        env1, rn_name1 = self._build_valid_envelope(revision=1, version_slug="3.4.16-ota.1", payload=b"v1-bytes")
        m1 = self.tmp / "m1.json"
        m1.write_text(json.dumps(env1), encoding="utf-8")

        res1 = publish_ota.publish_ota(self.ota_dir, m1, self.keys_path, self.stage_dir)
        self.assertEqual(res1["status"], "published")
        self.assertEqual(res1["revision"], 1)
        self.assertTrue((self.ota_dir / "bundles" / rn_name1).is_file())

        # Byte-identical replay at same revision is idempotent
        res1_again = publish_ota.publish_ota(self.ota_dir, m1, self.keys_path, self.stage_dir)
        self.assertEqual(res1_again["status"], "unchanged")

        # Modified manifest reusing revision 1 must fail
        env1_diff = json.loads(json.dumps(env1))
        env1_diff["manifest"]["publishedAt"] = "2026-12-10T12:05:00Z"
        env1_diff = _sign_manifest(env1_diff["manifest"], self.priv_pem)
        m1_diff = self.tmp / "m1-diff.json"
        m1_diff.write_text(json.dumps(env1_diff), encoding="utf-8")
        with self.assertRaisesRegex(publish_ota.OtaValidationError, "Reusing revision 1"):
            publish_ota.publish_ota(self.ota_dir, m1_diff, self.keys_path, self.stage_dir)

        # Publish revision 2
        env2, _ = self._build_valid_envelope(revision=2, version_slug="3.4.16-ota.2", payload=b"v2-bytes")
        m2 = self.tmp / "m2.json"
        m2.write_text(json.dumps(env2), encoding="utf-8")
        res2 = publish_ota.publish_ota(self.ota_dir, m2, self.keys_path, self.stage_dir)
        self.assertEqual(res2["revision"], 2)

        # Downgrade to revision 1 must fail
        with self.assertRaisesRegex(publish_ota.OtaValidationError, "Cannot publish older revision"):
            publish_ota.publish_ota(self.ota_dir, m1, self.keys_path, self.stage_dir)

        # Corrupting an installed immutable bundle prevents reuse
        (self.ota_dir / "bundles" / rn_name1).write_bytes(b"corrupted")
        with self.assertRaisesRegex(publish_ota.OtaValidationError, "Installed bundle corrupted"):
            publish_ota._resolve_bundle_source(
                rn_name1,
                env1["manifest"]["platforms"]["android"]["rnBundle"]["sha256"],
                env1["manifest"]["platforms"]["android"]["rnBundle"]["size"],
                None,
                self.ota_dir / "bundles",
            )

    def test_atomic_cutover_failure_keeps_previous_generation_intact(self) -> None:
        env1, _ = self._build_valid_envelope(revision=1, version_slug="3.4.16-ota.1", payload=b"v1")
        m1 = self.tmp / "m1.json"
        m1.write_text(json.dumps(env1), encoding="utf-8")
        publish_ota.publish_ota(self.ota_dir, m1, self.keys_path, self.stage_dir)
        current_link = self.ota_dir / "channels/stable/current"
        gen1_target = current_link.readlink()

        env2, _ = self._build_valid_envelope(revision=2, version_slug="3.4.16-ota.2", payload=b"v2")
        m2 = self.tmp / "m2.json"
        m2.write_text(json.dumps(env2), encoding="utf-8")

        def boom(_gen: Path) -> None:
            raise RuntimeError("simulated crash before atomic replace")

        with self.assertRaises(RuntimeError):
            publish_ota.publish_ota(
                self.ota_dir, m2, self.keys_path, self.stage_dir, _before_switch_hook=boom
            )

        self.assertEqual(current_link.readlink(), gen1_target)
        remaining_gens = [p.name for p in (self.ota_dir / "channels/stable").iterdir() if p.name.startswith("gen-")]
        self.assertEqual(remaining_gens, [str(gen1_target)])

    def test_kill_switch_rollback_to_previous_and_builtin(self) -> None:
        env1, rn_name1 = self._build_valid_envelope(revision=1, version_slug="3.4.16-ota.1", payload=b"good-v1")
        m1 = self.tmp / "m1.json"
        m1.write_text(json.dumps(env1), encoding="utf-8")
        publish_ota.publish_ota(self.ota_dir, m1, self.keys_path, self.stage_dir)

        env2, _ = self._build_valid_envelope(revision=2, version_slug="3.4.16-ota.2", payload=b"bad-v2")
        m2 = self.tmp / "m2.json"
        m2.write_text(json.dumps(env2), encoding="utf-8")
        publish_ota.publish_ota(self.ota_dir, m2, self.keys_path, self.stage_dir)

        # Rollback rev 3 -> restore rev 1 Android RN bundle WITHOUT re-uploading bundles_dir
        rb3_manifest = json.loads(json.dumps(env2["manifest"]))
        rb3_manifest["revision"] = 3
        rb3_manifest["disabledIds"] = ["android-rn-3.4.16-ota.2"]
        rb3_manifest["platforms"]["android"]["rnBundle"] = {
            **env1["manifest"]["platforms"]["android"]["rnBundle"],
            "rollbackTo": "android-rn-3.4.16-ota.1",
        }
        rb3_env = _sign_manifest(rb3_manifest, self.priv_pem)
        m3 = self.tmp / "m3.json"
        m3.write_text(json.dumps(rb3_env), encoding="utf-8")
        res3 = publish_ota.publish_ota(self.ota_dir, m3, self.keys_path, bundles_dir=None)
        self.assertEqual(res3["revision"], 3)
        self.assertIn(rn_name1, res3["bundles"])

        # Rollback rev 4 -> recall to builtin
        rb4_manifest = json.loads(json.dumps(rb3_manifest))
        rb4_manifest["revision"] = 4
        rb4_manifest["disabledIds"] = ["android-rn-3.4.16-ota.1", "android-rn-3.4.16-ota.2"]
        rb4_manifest["platforms"]["android"]["rnBundle"] = None
        rb4_manifest["platforms"]["android"]["rollbackTo"] = {"rnBundle": "builtin"}
        rb4_env = _sign_manifest(rb4_manifest, self.priv_pem)
        m4 = self.tmp / "m4.json"
        m4.write_text(json.dumps(rb4_env), encoding="utf-8")
        res4 = publish_ota.publish_ota(self.ota_dir, m4, self.keys_path, bundles_dir=None)
        self.assertEqual(res4["revision"], 4)

        live = json.loads((self.ota_dir / "channels/stable/current/latest.json").read_text(encoding="utf-8"))
        self.assertIsNone(live["manifest"]["platforms"]["android"]["rnBundle"])
        self.assertEqual(live["manifest"]["platforms"]["android"]["rollbackTo"], {"rnBundle": "builtin"})

    def test_validation_rejects_tampering_and_schema_violations(self) -> None:
        env, _ = self._build_valid_envelope(revision=1)
        keys = publish_ota.load_public_keys(self.keys_path)

        # 1. Tampered manifest without re-signing
        tampered = json.loads(json.dumps(env))
        tampered["manifest"]["revision"] = 99
        with self.assertRaisesRegex(publish_ota.OtaValidationError, "Manifest Ed25519"):
            publish_ota.validate_envelope(tampered, keys)

        # 2. Unknown keyId
        bad_key = json.loads(json.dumps(env))
        bad_key["keyId"] = "k999"
        with self.assertRaisesRegex(publish_ota.OtaValidationError, "Unknown or invalid keyId"):
            publish_ota.validate_envelope(bad_key, keys)

        # 3. Active bundle listed in disabledIds
        bad_disabled = json.loads(json.dumps(env["manifest"]))
        bad_disabled["disabledIds"] = ["android-rn-3.4.16-ota.1"]
        with self.assertRaisesRegex(publish_ota.OtaValidationError, "listed in disabledIds"):
            publish_ota.validate_envelope(_sign_manifest(bad_disabled, self.priv_pem), keys)

        # 4. Path traversal / external URL / query param
        for bad_path in (
            "https://evil.example/a.zip",
            "/downloads/ota/bundles/../evil.zip",
            "/downloads/ota/bundles/lume-ota-android-rn-3.4.16-ota.1-000000000000.zip?x=1",
        ):
            m = json.loads(json.dumps(env["manifest"]))
            m["platforms"]["android"]["rnBundle"]["path"] = bad_path
            with self.assertRaises(publish_ota.OtaValidationError):
                publish_ota.validate_envelope(_sign_manifest(m, self.priv_pem), keys)

        # 5. Tampered bundle field invalidates bundle Ed25519 signature even if manifest is re-signed
        m = json.loads(json.dumps(env["manifest"]))
        m["platforms"]["android"]["rnBundle"]["minNativeBuild"] = 1
        with self.assertRaisesRegex(publish_ota.OtaValidationError, "Ed25519 signature verification failed"):
            publish_ota.validate_envelope(_sign_manifest(m, self.priv_pem), keys)

        # 6. Missing hermesBytecodeVersion on rnBundle
        m = json.loads(json.dumps(env["manifest"]))
        m["platforms"]["android"]["rnBundle"]["hermesBytecodeVersion"] = None
        with self.assertRaisesRegex(publish_ota.OtaValidationError, "hermesBytecodeVersion is required"):
            publish_ota.validate_envelope(_sign_manifest(m, self.priv_pem), keys)

        # 7. Invalid channel
        m = json.loads(json.dumps(env["manifest"]))
        m["channel"] = "nightly"
        with self.assertRaisesRegex(publish_ota.OtaValidationError, "Invalid channel"):
            publish_ota.validate_envelope(_sign_manifest(m, self.priv_pem), keys)

    def test_cli_verify_and_publish_subcommands(self) -> None:
        env, _ = self._build_valid_envelope(revision=1)
        m1 = self.tmp / "cli-m1.json"
        m1.write_text(json.dumps(env), encoding="utf-8")

        verify_out = subprocess.check_output(
            [
                sys.executable,
                str(SITE_DIR / "publish_ota.py"),
                "verify",
                "--manifest",
                str(m1),
                "--bundles-dir",
                str(self.stage_dir),
                "--keys",
                str(self.keys_path),
                "--backend",
                "openssl",
            ],
            text=True,
        )
        self.assertEqual(json.loads(verify_out)["revision"], 1)

        pub_out = subprocess.check_output(
            [
                sys.executable,
                str(SITE_DIR / "publish_ota.py"),
                "publish",
                "--directory",
                str(self.ota_dir),
                "--manifest",
                str(m1),
                "--bundles-dir",
                str(self.stage_dir),
                "--keys",
                str(self.keys_path),
                "--backend",
                "openssl",
            ],
            text=True,
        )
        self.assertEqual(json.loads(pub_out)["status"], "published")


if __name__ == "__main__":
    unittest.main()
