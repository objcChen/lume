#!/usr/bin/env python3
"""Verify and atomically publish signed Lume OTA manifests and immutable bundles."""

from __future__ import annotations

import argparse
import base64
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import tempfile
from typing import Any

ED25519_SPKI_PREFIX = bytes.fromhex("302a300506032b6570032100")

ALLOWED_CHANNELS = frozenset({"stable", "canary"})
ALLOWED_PLATFORMS = frozenset({"android", "androidNext", "ios", "macos", "windows", "linux"})
MOBILE_PLATFORMS = frozenset({"android", "androidNext", "ios"})
DESKTOP_PLATFORMS = frozenset({"macos", "windows", "linux"})

KIND_TO_SHORT = {
    "rnBundle": "rn",
    "editorBundle": "editor",
    "rendererBundle": "renderer",
}

ALLOWED_SCOPES_BY_PLATFORM_KIND: dict[tuple[str, str], frozenset[str]] = {
    ("android", "rnBundle"): frozenset({"android"}),
    ("androidNext", "rnBundle"): frozenset({"android"}),
    ("ios", "rnBundle"): frozenset({"ios"}),
    ("android", "editorBundle"): frozenset({"mobile", "android"}),
    ("androidNext", "editorBundle"): frozenset({"mobile", "android"}),
    ("ios", "editorBundle"): frozenset({"mobile", "ios"}),
    ("macos", "rendererBundle"): frozenset({"desktop", "macos"}),
    ("windows", "rendererBundle"): frozenset({"desktop", "windows"}),
    ("linux", "rendererBundle"): frozenset({"desktop", "linux"}),
}

BUNDLE_ID_RE = re.compile(r"^[0-9A-Za-z][0-9A-Za-z._-]{0,95}$")
BUNDLE_VERSION_RE = re.compile(r"^[0-9]+\.[0-9]+\.[0-9]+(?:[+-][0-9A-Za-z._-]+)?$")
SEMVER_RE = re.compile(r"^[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?$")
SHA256_RE = re.compile(r"^[0-9a-f]{64}$")
KEY_ID_RE = re.compile(r"^[0-9A-Za-z._-]{1,32}$")
ISO_UTC_RE = re.compile(r"^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]{1,6})?Z$")
BUNDLE_FILENAME_RE = re.compile(
    r"^lume-ota-(android|ios|mobile|macos|windows|linux|desktop)-(rn|editor|renderer)-([0-9A-Za-z._-]{1,64})-([0-9a-f]{12})\.zip$"
)
NATIVE_RELEASE_SUFFIX = {
    "android": "arm64.apk",
    "androidNext": "arm64.apk",
    "ios": "Unsigned.ipa",
    "macos": "macOS-arm64.dmg",
    "windows": "Windows-x64.exe",
    "linux": "Linux-x64.AppImage",
}


class OtaValidationError(ValueError):
    """Raised when an OTA manifest, signature, or bundle violates invariants."""


def _check_no_floats(value: Any, path: str = "manifest") -> None:
    if isinstance(value, bool) or value is None or isinstance(value, (str, int)):
        return
    if isinstance(value, float):
        raise OtaValidationError(f"Floating-point numbers are not allowed at {path}")
    if isinstance(value, list):
        for idx, item in enumerate(value):
            _check_no_floats(item, f"{path}[{idx}]")
        return
    if isinstance(value, dict):
        for key, item in value.items():
            if not isinstance(key, str):
                raise OtaValidationError(f"Non-string object key at {path}")
            _check_no_floats(item, f"{path}.{key}")
        return
    raise OtaValidationError(f"Unsupported value type at {path}: {type(value).__name__}")


def canonical_json(obj: Any) -> str:
    """Serialize JSON deterministically (sorted keys, compact separators, raw UTF-8)."""
    _check_no_floats(obj)
    return json.dumps(obj, sort_keys=True, separators=(",", ":"), ensure_ascii=False, allow_nan=False)


def manifest_signing_payload(manifest: dict[str, Any]) -> bytes:
    """Return the exact UTF-8 byte sequence signed for an OTA manifest."""
    return ("lume-ota-manifest-v1\n" + canonical_json(manifest)).encode("utf-8")


def bundle_signing_payload(
    *,
    scope: str,
    kind: str,
    bundle_id: str,
    sha256: str,
    size: int,
    min_native_build: int | None,
    max_native_build: int | None,
    hermes_bytecode_version: int | None,
) -> bytes:
    """Return the exact 9-line UTF-8 payload signed for an OTA bundle."""
    lines = [
        "lume-ota-bundle-v1",
        f"scope={scope}",
        f"kind={kind}",
        f"id={bundle_id}",
        f"sha256={sha256}",
        f"size={size}",
        f"minNativeBuild={'' if min_native_build is None else min_native_build}",
        f"maxNativeBuild={'' if max_native_build is None else max_native_build}",
        f"hermesBytecodeVersion={'' if hermes_bytecode_version is None else hermes_bytecode_version}",
    ]
    return "\n".join(lines).encode("utf-8")


def raw_pubkey_to_pem(raw_pubkey: bytes) -> bytes:
    if len(raw_pubkey) != 32:
        raise OtaValidationError(f"Ed25519 raw public key must be 32 bytes, got {len(raw_pubkey)}")
    spki_der = ED25519_SPKI_PREFIX + raw_pubkey
    b64 = base64.b64encode(spki_der).decode("ascii")
    lines = [b64[i : i + 64] for i in range(0, len(b64), 64)]
    return ("-----BEGIN PUBLIC KEY-----\n" + "\n".join(lines) + "\n-----END PUBLIC KEY-----\n").encode("ascii")


def load_public_keys(keys_path: Path) -> dict[str, bytes]:
    """Load keyId -> 32-byte raw Ed25519 public key map from JSON."""
    data = json.loads(keys_path.read_text(encoding="utf-8"))
    if not isinstance(data, dict) or not data:
        raise OtaValidationError(f"Keys file must be a non-empty JSON object: {keys_path}")
    keys: dict[str, bytes] = {}
    for key_id, encoded in data.items():
        if not isinstance(key_id, str) or not KEY_ID_RE.fullmatch(key_id):
            raise OtaValidationError(f"Invalid keyId in {keys_path}: {key_id!r}")
        if not isinstance(encoded, str):
            raise OtaValidationError(f"Public key for {key_id} must be a base64 string")
        try:
            raw = base64.b64decode(encoded, validate=True)
        except Exception as exc:
            raise OtaValidationError(f"Invalid base64 public key for {key_id}") from exc
        if len(raw) != 32:
            raise OtaValidationError(f"Public key {key_id} must decode to 32 bytes, got {len(raw)}")
        keys[key_id] = raw
    return keys


def _decode_signature(signature_b64: str) -> bytes:
    if not isinstance(signature_b64, str) or not signature_b64:
        raise OtaValidationError("Signature must be a non-empty base64 string")
    try:
        raw = base64.b64decode(signature_b64, validate=True)
    except Exception as exc:
        raise OtaValidationError("Invalid base64 signature") from exc
    if len(raw) != 64:
        raise OtaValidationError(f"Ed25519 signature must be 64 bytes, got {len(raw)}")
    return raw


def verify_ed25519(payload: bytes, signature_b64: str, raw_pubkey: bytes, backend: str = "auto") -> bool:
    """Verify an Ed25519 signature using cryptography or openssl CLI."""
    sig = _decode_signature(signature_b64)
    if len(raw_pubkey) != 32:
        raise OtaValidationError("Ed25519 public key must be 32 bytes")

    if backend in ("auto", "cryptography"):
        try:
            from cryptography.exceptions import InvalidSignature
            from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey
        except ImportError:
            if backend == "cryptography":
                raise
        else:
            pub = Ed25519PublicKey.from_public_bytes(raw_pubkey)
            try:
                pub.verify(sig, payload)
                return True
            except InvalidSignature:
                return False

    if backend not in ("auto", "openssl"):
        raise ValueError(f"Unsupported verification backend: {backend}")

    with tempfile.TemporaryDirectory(prefix="lume-ota-verify-") as tmp:
        tmp_dir = Path(tmp)
        pub_path = tmp_dir / "pub.pem"
        msg_path = tmp_dir / "msg.bin"
        sig_path = tmp_dir / "sig.bin"
        pub_path.write_bytes(raw_pubkey_to_pem(raw_pubkey))
        msg_path.write_bytes(payload)
        sig_path.write_bytes(sig)
        result = subprocess.run(
            [
                "openssl",
                "pkeyutl",
                "-verify",
                "-pubin",
                "-inkey",
                str(pub_path),
                "-rawin",
                "-in",
                str(msg_path),
                "-sigfile",
                str(sig_path),
            ],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            check=False,
        )
        return result.returncode == 0


def sign_ed25519(payload: bytes, private_key_pem: Path, backend: str = "auto") -> str:
    """Sign bytes with an Ed25519 PEM private key and return base64 64-byte signature."""
    if backend in ("auto", "cryptography"):
        try:
            from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
            from cryptography.hazmat.primitives.serialization import load_pem_private_key
        except ImportError:
            if backend == "cryptography":
                raise
        else:
            key = load_pem_private_key(private_key_pem.read_bytes(), password=None)
            if not isinstance(key, Ed25519PrivateKey):
                raise OtaValidationError(f"Key is not Ed25519: {private_key_pem}")
            return base64.b64encode(key.sign(payload)).decode("ascii")

    if backend not in ("auto", "openssl"):
        raise ValueError(f"Unsupported signing backend: {backend}")

    with tempfile.TemporaryDirectory(prefix="lume-ota-sign-") as tmp:
        tmp_dir = Path(tmp)
        msg_path = tmp_dir / "msg.bin"
        sig_path = tmp_dir / "sig.bin"
        msg_path.write_bytes(payload)
        subprocess.run(
            [
                "openssl",
                "pkeyutl",
                "-sign",
                "-inkey",
                str(private_key_pem),
                "-rawin",
                "-in",
                str(msg_path),
                "-out",
                str(sig_path),
            ],
            check=True,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
        )
        return base64.b64encode(sig_path.read_bytes()).decode("ascii")


def sha256_file(path: Path) -> str:
    checksum = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            checksum.update(chunk)
    return checksum.hexdigest()


def _is_positive_int(value: Any) -> bool:
    return isinstance(value, int) and not isinstance(value, bool) and value >= 1


def _validate_optional_int(value: Any, name: str, minimum: int = 1) -> int | None:
    if value is None:
        return None
    if isinstance(value, bool) or not isinstance(value, int) or value < minimum:
        raise OtaValidationError(f"{name} must be null or integer >= {minimum}")
    return value


def _validate_optional_semver(value: Any, name: str) -> str | None:
    if value is None:
        return None
    if not isinstance(value, str) or not SEMVER_RE.fullmatch(value):
        raise OtaValidationError(f"{name} must be null or valid semver")
    return value


def _validate_native_release(platform: str, release: Any) -> None:
    if release is None:
        return
    if not isinstance(release, dict):
        raise OtaValidationError(f"platforms.{platform}.nativeRelease must be object or null")
    version = release.get("version")
    build = release.get("build")
    version_code = release.get("versionCode")
    rel_path = release.get("path")
    size = release.get("size")
    sha = release.get("sha256")
    suffix = NATIVE_RELEASE_SUFFIX[platform]
    if not isinstance(version, str) or not re.fullmatch(r"[0-9]+\.[0-9]+\.[0-9]+", version):
        raise OtaValidationError(f"Invalid nativeRelease.version for {platform}")
    if not _is_positive_int(build) or not _is_positive_int(version_code):
        raise OtaValidationError(f"Invalid nativeRelease build/versionCode for {platform}")
    if platform == "ios" and version_code != build:
        raise OtaValidationError("iOS nativeRelease versionCode must equal build")
    if not _is_positive_int(size):
        raise OtaValidationError(f"Invalid nativeRelease.size for {platform}")
    if not isinstance(sha, str) or not SHA256_RE.fullmatch(sha):
        raise OtaValidationError(f"Invalid nativeRelease.sha256 for {platform}")
    expected_path = f"/downloads/releases/Lume-{build}-{suffix}"
    if rel_path != expected_path:
        raise OtaValidationError(
            f"Invalid nativeRelease.path for {platform}: expected {expected_path}, got {rel_path!r}"
        )


def _validate_rollback_target(value: Any, disabled_ids: set[str], field: str) -> None:
    if value is None or value == "builtin":
        return
    if not isinstance(value, str) or not BUNDLE_ID_RE.fullmatch(value):
        raise OtaValidationError(f"{field} must be null, 'builtin', or a valid bundle ID")
    if value in disabled_ids:
        raise OtaValidationError(f"{field} references disabled bundle ID {value!r}")


def _validate_bundle(
    *,
    platform: str,
    kind: str,
    bundle: Any,
    disabled_ids: set[str],
    pubkey: bytes,
    backend: str,
) -> dict[str, Any]:
    prefix = f"platforms.{platform}.{kind}"
    if not isinstance(bundle, dict):
        raise OtaValidationError(f"{prefix} must be an object or null")

    bundle_id = bundle.get("id")
    if not isinstance(bundle_id, str) or not BUNDLE_ID_RE.fullmatch(bundle_id):
        raise OtaValidationError(f"Invalid {prefix}.id: {bundle_id!r}")
    if bundle_id in disabled_ids:
        raise OtaValidationError(f"Active bundle {prefix}.id={bundle_id!r} is listed in disabledIds")

    version = bundle.get("version")
    if not isinstance(version, str) or not BUNDLE_VERSION_RE.fullmatch(version):
        raise OtaValidationError(f"Invalid {prefix}.version: {version!r}")

    scope = bundle.get("scope")
    allowed_scopes = ALLOWED_SCOPES_BY_PLATFORM_KIND.get((platform, kind))
    if not allowed_scopes or scope not in allowed_scopes:
        raise OtaValidationError(f"Invalid {prefix}.scope={scope!r} (allowed: {sorted(allowed_scopes or ())})")

    sha = bundle.get("sha256")
    if not isinstance(sha, str) or not SHA256_RE.fullmatch(sha):
        raise OtaValidationError(f"Invalid {prefix}.sha256")

    size = bundle.get("size")
    if not _is_positive_int(size):
        raise OtaValidationError(f"Invalid {prefix}.size")

    rel_path = bundle.get("path")
    if not isinstance(rel_path, str) or not rel_path.startswith("/downloads/ota/bundles/"):
        raise OtaValidationError(f"Invalid {prefix}.path: {rel_path!r}")
    filename = rel_path.removeprefix("/downloads/ota/bundles/")
    if "/" in filename or "\\" in filename or "?" in filename or "#" in filename or ".." in filename:
        raise OtaValidationError(f"Unsafe {prefix}.path: {rel_path!r}")
    match = BUNDLE_FILENAME_RE.fullmatch(filename)
    if not match:
        raise OtaValidationError(f"Filename does not match OTA grammar: {filename!r}")
    file_scope, file_short_kind, _, file_hash12 = match.groups()
    if file_scope != scope:
        raise OtaValidationError(f"{prefix} filename scope {file_scope!r} != bundle scope {scope!r}")
    if file_short_kind != KIND_TO_SHORT[kind]:
        raise OtaValidationError(
            f"{prefix} filename kind {file_short_kind!r} != expected {KIND_TO_SHORT[kind]!r}"
        )
    if file_hash12 != sha[:12]:
        raise OtaValidationError(f"{prefix} filename hash suffix {file_hash12!r} != sha256[:12] {sha[:12]!r}")

    min_build = _validate_optional_int(bundle.get("minNativeBuild"), f"{prefix}.minNativeBuild", minimum=1)
    max_build = _validate_optional_int(bundle.get("maxNativeBuild"), f"{prefix}.maxNativeBuild", minimum=1)
    if min_build is not None and max_build is not None and min_build > max_build:
        raise OtaValidationError(f"{prefix}.minNativeBuild ({min_build}) > maxNativeBuild ({max_build})")

    _validate_optional_semver(bundle.get("minAppVersion"), f"{prefix}.minAppVersion")
    _validate_optional_semver(bundle.get("maxAppVersion"), f"{prefix}.maxAppVersion")

    fingerprint = bundle.get("nativeFingerprint")
    if fingerprint is not None and (not isinstance(fingerprint, str) or not fingerprint or len(fingerprint) > 128):
        raise OtaValidationError(f"Invalid {prefix}.nativeFingerprint")

    hbc_version = _validate_optional_int(
        bundle.get("hermesBytecodeVersion"), f"{prefix}.hermesBytecodeVersion", minimum=1
    )
    if kind == "rnBundle" and hbc_version is None:
        raise OtaValidationError(f"{prefix}.hermesBytecodeVersion is required for rnBundle")
    if kind != "rnBundle" and hbc_version is not None:
        raise OtaValidationError(f"{prefix}.hermesBytecodeVersion must be null for {kind}")

    excluded_paths = bundle.get("excludedPaths")
    if excluded_paths is not None:
        if not isinstance(excluded_paths, list) or not all(
            isinstance(item, str) and item and not item.startswith("/") and ".." not in item
            for item in excluded_paths
        ):
            raise OtaValidationError(f"Invalid {prefix}.excludedPaths")

    mandatory = bundle.get("mandatory")
    if not isinstance(mandatory, bool):
        raise OtaValidationError(f"{prefix}.mandatory must be boolean")

    notes = bundle.get("notes")
    if not isinstance(notes, str):
        raise OtaValidationError(f"{prefix}.notes must be string")

    _validate_rollback_target(bundle.get("rollbackTo"), disabled_ids, f"{prefix}.rollbackTo")

    sig = bundle.get("signature")
    payload = bundle_signing_payload(
        scope=scope,
        kind=kind,
        bundle_id=bundle_id,
        sha256=sha,
        size=size,
        min_native_build=min_build,
        max_native_build=max_build,
        hermes_bytecode_version=hbc_version,
    )
    if not verify_ed25519(payload, sig, pubkey, backend=backend):
        raise OtaValidationError(f"Ed25519 signature verification failed for {prefix} ({bundle_id})")

    return {
        "platform": platform,
        "kind": kind,
        "id": bundle_id,
        "filename": filename,
        "sha256": sha,
        "size": size,
    }


def validate_envelope(
    envelope: Any,
    public_keys: dict[str, bytes],
    *,
    backend: str = "auto",
) -> tuple[dict[str, Any], list[dict[str, Any]]]:
    """Validate schema and Ed25519 signatures for the manifest and all referenced bundles."""
    if not isinstance(envelope, dict):
        raise OtaValidationError("Envelope must be a JSON object")
    if envelope.get("schemaVersion") != 1:
        raise OtaValidationError(f"Unsupported schemaVersion: {envelope.get('schemaVersion')!r}")

    key_id = envelope.get("keyId")
    if not isinstance(key_id, str) or key_id not in public_keys:
        raise OtaValidationError(f"Unknown or invalid keyId: {key_id!r}")
    pubkey = public_keys[key_id]

    manifest = envelope.get("manifest")
    if not isinstance(manifest, dict):
        raise OtaValidationError("Envelope.manifest must be a JSON object")
    _check_no_floats(manifest)

    manifest_sig = envelope.get("signature")
    if not verify_ed25519(manifest_signing_payload(manifest), manifest_sig, pubkey, backend=backend):
        raise OtaValidationError("Manifest Ed25519 signature verification failed")

    channel = manifest.get("channel")
    if channel not in ALLOWED_CHANNELS:
        raise OtaValidationError(f"Invalid channel: {channel!r}")

    revision = manifest.get("revision")
    if not _is_positive_int(revision):
        raise OtaValidationError("manifest.revision must be a positive integer")

    published_at = manifest.get("publishedAt")
    if not isinstance(published_at, str) or not ISO_UTC_RE.fullmatch(published_at):
        raise OtaValidationError(f"Invalid manifest.publishedAt: {published_at!r}")

    disabled_raw = manifest.get("disabledIds")
    if not isinstance(disabled_raw, list) or not all(
        isinstance(item, str) and BUNDLE_ID_RE.fullmatch(item) for item in disabled_raw
    ):
        raise OtaValidationError("manifest.disabledIds must be a list of valid bundle IDs")
    disabled_ids = set(disabled_raw)

    platforms = manifest.get("platforms")
    if not isinstance(platforms, dict):
        raise OtaValidationError("manifest.platforms must be an object")
    unknown_platforms = set(platforms) - ALLOWED_PLATFORMS
    if unknown_platforms:
        raise OtaValidationError(f"Unknown platforms in manifest: {sorted(unknown_platforms)}")

    bundles_by_filename: dict[str, dict[str, Any]] = {}
    for platform, entry in platforms.items():
        if entry is None:
            continue
        if not isinstance(entry, dict):
            raise OtaValidationError(f"platforms.{platform} must be an object or null")

        valid_kinds = ("rnBundle", "editorBundle") if platform in MOBILE_PLATFORMS else ("rendererBundle",)
        allowed_entry_keys = set(valid_kinds) | {"nativeRelease", "rollbackTo"}
        unknown_keys = set(entry) - allowed_entry_keys
        if unknown_keys:
            raise OtaValidationError(f"Unknown keys in platforms.{platform}: {sorted(unknown_keys)}")

        _validate_native_release(platform, entry.get("nativeRelease"))

        platform_rollback = entry.get("rollbackTo")
        if platform_rollback is not None:
            if not isinstance(platform_rollback, dict):
                raise OtaValidationError(f"platforms.{platform}.rollbackTo must be an object or null")
            for rb_kind, rb_target in platform_rollback.items():
                if rb_kind not in valid_kinds:
                    raise OtaValidationError(f"Invalid rollbackTo kind {rb_kind!r} for {platform}")
                _validate_rollback_target(
                    rb_target, disabled_ids, f"platforms.{platform}.rollbackTo.{rb_kind}"
                )

        for kind in valid_kinds:
            bundle = entry.get(kind)
            if bundle is None:
                continue
            info = _validate_bundle(
                platform=platform,
                kind=kind,
                bundle=bundle,
                disabled_ids=disabled_ids,
                pubkey=pubkey,
                backend=backend,
            )
            existing = bundles_by_filename.get(info["filename"])
            if existing is not None and (
                existing["sha256"] != info["sha256"] or existing["size"] != info["size"]
            ):
                raise OtaValidationError(f"Conflicting metadata for shared bundle {info['filename']}")
            bundles_by_filename[info["filename"]] = info

    return manifest, list(bundles_by_filename.values())


def _resolve_bundle_source(
    filename: str,
    expected_sha256: str,
    expected_size: int,
    bundles_dir: Path | None,
    installed_bundles_dir: Path | None,
) -> Path | None:
    """Locate and verify a bundle file in staging or already-installed immutable storage."""
    if bundles_dir is not None:
        staged = bundles_dir / filename
        if staged.is_file():
            actual_size = staged.stat().st_size
            actual_sha = sha256_file(staged)
            if actual_size != expected_size or actual_sha != expected_sha256:
                raise OtaValidationError(
                    f"Staged bundle checksum/size mismatch for {filename}: "
                    f"got size={actual_size} sha256={actual_sha}"
                )
            return staged

    if installed_bundles_dir is not None:
        installed = installed_bundles_dir / filename
        if installed.is_file():
            actual_size = installed.stat().st_size
            actual_sha = sha256_file(installed)
            if actual_size != expected_size or actual_sha != expected_sha256:
                raise OtaValidationError(
                    f"Installed bundle corrupted for {filename}: "
                    f"got size={actual_size} sha256={actual_sha}"
                )
            return None  # Already present and verified

    raise OtaValidationError(f"Missing bundle file {filename} in staged and installed directories")


def _install_immutable_bundle(source: Path, dest_dir: Path, expected_sha256: str, expected_size: int) -> None:
    target = dest_dir / source.name
    if not target.exists():
        fd, tmp_name = tempfile.mkstemp(prefix=".bundle-", dir=dest_dir)
        os.close(fd)
        tmp_path = Path(tmp_name)
        try:
            shutil.copyfile(source, tmp_path)
            if tmp_path.stat().st_size != expected_size or sha256_file(tmp_path) != expected_sha256:
                raise OtaValidationError(f"Bundle changed during copy: {source}")
            tmp_path.chmod(0o644)
            try:
                os.link(tmp_path, target)
            except FileExistsError:
                pass
        finally:
            tmp_path.unlink(missing_ok=True)
    if target.stat().st_size != expected_size or sha256_file(target) != expected_sha256:
        raise OtaValidationError(f"Refusing to overwrite immutable OTA bundle: {target}")


def _prune_generations(channel_dir: Path, active_name: str, keep: int) -> None:
    if keep < 1:
        return
    generations = sorted(
        (p for p in channel_dir.iterdir() if p.is_dir() and p.name.startswith("gen-")),
        key=lambda p: p.stat().st_mtime,
        reverse=True,
    )
    retained = 0
    for gen in generations:
        if gen.name == active_name:
            retained += 1
            continue
        if retained < keep:
            retained += 1
            continue
        shutil.rmtree(gen, ignore_errors=True)


def verify_release(
    manifest_path: Path,
    keys_path: Path,
    bundles_dir: Path | None = None,
    installed_directory: Path | None = None,
    *,
    backend: str = "auto",
) -> dict[str, Any]:
    """Validate manifest envelope, Ed25519 signatures, and all referenced bundle files."""
    public_keys = load_public_keys(keys_path)
    envelope = json.loads(manifest_path.read_text(encoding="utf-8"))
    manifest, bundles = validate_envelope(envelope, public_keys, backend=backend)
    installed_bundles = (installed_directory / "bundles") if installed_directory else None
    for item in bundles:
        _resolve_bundle_source(
            item["filename"],
            item["sha256"],
            item["size"],
            bundles_dir,
            installed_bundles,
        )
    return {
        "channel": manifest["channel"],
        "revision": manifest["revision"],
        "bundleCount": len(bundles),
        "bundles": [item["filename"] for item in bundles],
    }


def publish_ota(
    directory: Path,
    manifest_path: Path,
    keys_path: Path,
    bundles_dir: Path | None = None,
    *,
    keep_generations: int = 10,
    backend: str = "auto",
    _before_switch_hook: Any = None,
) -> dict[str, Any]:
    """Verify and atomically publish a signed OTA manifest and its bundles."""
    public_keys = load_public_keys(keys_path)
    raw_text = manifest_path.read_text(encoding="utf-8")
    envelope = json.loads(raw_text)
    manifest, bundles = validate_envelope(envelope, public_keys, backend=backend)
    channel = manifest["channel"]
    formatted_envelope = json.dumps(envelope, indent=2, ensure_ascii=False) + "\n"

    directory.mkdir(parents=True, exist_ok=True)
    installed_bundles_dir = directory / "bundles"
    installed_bundles_dir.mkdir(exist_ok=True)
    channel_dir = directory / "channels" / channel
    channel_dir.mkdir(parents=True, exist_ok=True)

    lock_path = directory / ".publish-ota.lock"
    with lock_path.open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)

        current_manifest_path = channel_dir / "current" / "latest.json"
        if current_manifest_path.exists():
            previous_envelope = json.loads(current_manifest_path.read_text(encoding="utf-8"))
            previous_manifest = previous_envelope.get("manifest", {})
            prev_rev = previous_manifest.get("revision", 0)
            new_rev = manifest["revision"]
            if new_rev < prev_rev:
                raise OtaValidationError(
                    f"Cannot publish older revision {new_rev} < current {prev_rev} on channel {channel}"
                )
            if new_rev == prev_rev:
                if canonical_json(previous_envelope) != canonical_json(envelope):
                    raise OtaValidationError(
                        f"Reusing revision {new_rev} on channel {channel} requires an identical manifest"
                    )
                # Ensure all referenced bundles are still intact on disk
                for item in bundles:
                    _resolve_bundle_source(
                        item["filename"],
                        item["sha256"],
                        item["size"],
                        bundles_dir,
                        installed_bundles_dir,
                    )
                return {
                    "channel": channel,
                    "revision": new_rev,
                    "status": "unchanged",
                    "bundles": [item["filename"] for item in bundles],
                }

        to_install: list[tuple[Path, str, int]] = []
        for item in bundles:
            source = _resolve_bundle_source(
                item["filename"],
                item["sha256"],
                item["size"],
                bundles_dir,
                installed_bundles_dir,
            )
            if source is not None:
                to_install.append((source, item["sha256"], item["size"]))

        for source, expected_sha, expected_size in to_install:
            _install_immutable_bundle(source, installed_bundles_dir, expected_sha, expected_size)

        generation = Path(tempfile.mkdtemp(prefix=f"gen-r{manifest['revision']}-", dir=channel_dir))
        pointer = channel_dir / f".{generation.name}"
        try:
            generation.chmod(0o755)
            out_manifest = generation / "latest.json"
            out_manifest.write_text(formatted_envelope, encoding="utf-8")
            out_manifest.chmod(0o644)
            if _before_switch_hook is not None:
                _before_switch_hook(generation)
            pointer.symlink_to(generation.name)
            os.replace(pointer, channel_dir / "current")
        except BaseException:
            pointer.unlink(missing_ok=True)
            shutil.rmtree(generation, ignore_errors=True)
            raise

        _prune_generations(channel_dir, generation.name, keep_generations)

    return {
        "channel": channel,
        "revision": manifest["revision"],
        "status": "published",
        "generation": generation.name,
        "bundles": [item["filename"] for item in bundles],
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    subparsers = parser.add_subparsers(dest="command", required=True)

    publish_parser = subparsers.add_parser("publish", help="Verify and atomically publish a signed OTA manifest.")
    publish_parser.add_argument("--directory", type=Path, required=True, help="OTA root dir (e.g. /data/lume/downloads/ota)")
    publish_parser.add_argument("--manifest", type=Path, required=True, help="Signed latest.json envelope file")
    publish_parser.add_argument("--keys", type=Path, required=True, help="JSON map of keyId -> base64 Ed25519 pubkey")
    publish_parser.add_argument("--bundles-dir", type=Path, help="Optional directory containing new bundle .zip files")
    publish_parser.add_argument("--keep-generations", type=int, default=10, help="Number of channel generations to retain")
    publish_parser.add_argument("--backend", choices=("auto", "openssl", "cryptography"), default="auto")

    verify_parser = subparsers.add_parser("verify", help="Dry-run validate a signed OTA manifest and bundles.")
    verify_parser.add_argument("--manifest", type=Path, required=True)
    verify_parser.add_argument("--keys", type=Path, required=True)
    verify_parser.add_argument("--bundles-dir", type=Path)
    verify_parser.add_argument("--directory", type=Path, help="Optional existing OTA root dir to resolve retained bundles")
    verify_parser.add_argument("--backend", choices=("auto", "openssl", "cryptography"), default="auto")

    args = parser.parse_args(argv)
    if args.command == "publish":
        result = publish_ota(
            args.directory,
            args.manifest,
            args.keys,
            args.bundles_dir,
            keep_generations=args.keep_generations,
            backend=args.backend,
        )
    else:
        result = verify_release(
            args.manifest,
            args.keys,
            args.bundles_dir,
            args.directory,
            backend=args.backend,
        )
    print(json.dumps(result, indent=2, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
