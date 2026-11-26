#!/usr/bin/env python3
"""Publish two immutable packages and switch the download page and manifest together."""

import argparse
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import tempfile

SITE = Path(__file__).resolve().parent


def digest(package):
    checksum = hashlib.sha256()
    with package.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            checksum.update(chunk)
    return checksum.hexdigest()


def release(package, version, suffix, version_code=None):
    match = re.fullmatch(rf"Lume-([1-9][0-9]*)-{re.escape(suffix)}", package.name)
    if not match or not package.is_file() or not package.stat().st_size:
        raise ValueError(f"Invalid release package: {package}")
    return {
        "version": version,
        "build": int(match[1]),
        "versionCode": int(match[1]) if version_code is None else version_code,
        "path": f"/downloads/releases/{package.name}",
        "size": package.stat().st_size,
        "sha256": digest(package),
    }


def install_package(source, packages, expected):
    target = packages / source.name
    if not target.exists():
        fd, name = tempfile.mkstemp(dir=packages)
        os.close(fd)
        temporary = Path(name)
        try:
            shutil.copyfile(source, temporary)
            if digest(temporary) != expected:
                raise ValueError(f"Checksum changed during copy: {source}")
            temporary.chmod(0o644)
            try:
                os.link(temporary, target)
            except FileExistsError:
                pass
        finally:
            temporary.unlink()
    if digest(target) != expected:
        raise ValueError(f"Refusing to overwrite immutable release: {target}")


def publish(directory, android, ios, version, android_version_code):
    if not re.fullmatch(r"[0-9]+\.[0-9]+\.[0-9]+", version):
        raise ValueError("Expected a major.minor.patch release version")
    if android_version_code < 1:
        raise ValueError("Expected a positive Android versionCode")
    manifest = {
        "android": release(android, version, "arm64.apk", android_version_code),
        "ios": release(ios, version, "Unsigned.ipa"),
    }
    directory.mkdir(parents=True, exist_ok=True)
    packages = directory / "releases"
    packages.mkdir(exist_ok=True)
    # Serialize publishing and prevent an older build from becoming the update target.
    lock_path = directory / ".publish.lock"
    with lock_path.open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        previous = directory / "current/latest.json"
        if previous.exists():
            published = json.loads(previous.read_text())
            for platform, item in manifest.items():
                if item["versionCode"] < published[platform]["versionCode"]:
                    raise ValueError(f"Cannot publish an older {platform} build")
                if item["versionCode"] == published[platform]["versionCode"] and item != published[platform]:
                    raise ValueError(f"Reusing a {platform} versionCode requires the same package")
        for platform, source in (("android", android), ("ios", ios)):
            install_package(source, packages, manifest[platform]["sha256"])
        generation = Path(tempfile.mkdtemp(prefix="site-", dir=directory))
        pointer = directory / f".{generation.name}"
        try:
            generation.chmod(0o755)
            page = (SITE / "index.html").read_text(encoding="utf-8")
            for platform, item in manifest.items():
                fmt = f"{item['version']} · 构建 {item['build']} · {item['size'] / 1024**2:.1f} MiB"
                if platform == "android":
                    fmt += " · ARM64"
                marker = f"__LUME_{platform.upper()}_"
                page = page.replace(marker + "PATH__", item["path"]).replace(marker + "INFO__", fmt)
            (generation / "index.html").write_text(page, encoding="utf-8")
            (generation / "latest.json").write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
            for name in ("lume.css", "lume-icon.png", "lume-splash.png"):
                shutil.copyfile(SITE / name, generation / name)
            for asset in generation.iterdir():
                asset.chmod(0o644)
            pointer.symlink_to(generation.name)
            os.replace(pointer, directory / "current")
        except BaseException:
            pointer.unlink(missing_ok=True)
            shutil.rmtree(generation)
            raise
    print(json.dumps(manifest, indent=2))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--directory", type=Path, required=True)
    parser.add_argument("--android", type=Path, required=True)
    parser.add_argument("--ios", type=Path, required=True)
    parser.add_argument("--version", required=True)
    parser.add_argument("--android-version-code", type=int, required=True)
    args = parser.parse_args()
    publish(args.directory, args.android, args.ios, args.version, args.android_version_code)
