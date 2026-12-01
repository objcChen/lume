#!/usr/bin/env python3
"""Publish immutable packages and switch the download page and manifest together."""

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


def publish(directory, android, ios, version, android_version_code, macos=None, android_next=None, android_next_version_code=None):
    if not re.fullmatch(r"[0-9]+\.[0-9]+\.[0-9]+", version):
        raise ValueError("Expected a major.minor.patch release version")
    if android_version_code < 1:
        raise ValueError("Expected a positive Android versionCode")
    sources = {"android": android, "ios": ios}
    manifest = {
        "android": release(android, version, "arm64.apk", android_version_code),
        "ios": release(ios, version, "Unsigned.ipa"),
    }
    if (android_next is None) != (android_next_version_code is None):
        raise ValueError("New Android APK and versionCode must be provided together")
    if android_next is not None:
        if android_next_version_code < 1:
            raise ValueError("Expected a positive new Android versionCode")
        sources["androidNext"] = android_next
        manifest["androidNext"] = release(
            android_next, version, "arm64.apk", android_next_version_code
        )
    if macos is not None:
        sources["macos"] = macos
        manifest["macos"] = release(macos, version, "macOS-arm64.dmg")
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
            if macos is None and "macos" in published:
                manifest["macos"] = published["macos"]
            if android_next is None and "androidNext" in published:
                manifest["androidNext"] = published["androidNext"]
            for platform, item in manifest.items():
                old = published.get(platform)
                if old is None:
                    continue
                if item["versionCode"] < old["versionCode"]:
                    raise ValueError(f"Cannot publish an older {platform} build")
                if item["versionCode"] == old["versionCode"] and item != old:
                    raise ValueError(f"Reusing a {platform} versionCode requires the same package")
        for platform, source in sources.items():
            install_package(source, packages, manifest[platform]["sha256"])
        generation = Path(tempfile.mkdtemp(prefix="site-", dir=directory))
        pointer = directory / f".{generation.name}"
        try:
            generation.chmod(0o755)
            page = (SITE / "index.html").read_text(encoding="utf-8")
            if "macos" not in manifest:
                page = re.sub(r"<!-- LUME_MACOS_START -->.*?<!-- LUME_MACOS_END -->", "", page, flags=re.S)
            other_platforms = "Windows 和其他平台" if "macos" in manifest else "macOS、Windows 和其他平台"
            page = page.replace("__LUME_OTHER_PLATFORMS__", other_platforms)
            for platform, item in manifest.items():
                fmt = f"{item['version']} · 构建 {item['build']} · {item['size'] / 1024**2:.1f} MiB"
                if platform in ("android", "androidNext"):
                    fmt += " · ARM64"
                if platform == "macos":
                    fmt += " · Apple 芯片"
                marker = f"__LUME_{platform.upper()}_"
                if platform == "android" and "androidNext" in manifest:
                    continue
                if platform == "androidNext":
                    marker = "__LUME_ANDROID_"
                    page = page.replace(
                        "已安装 Lume 时可以直接覆盖更新。",
                        "新版可与旧版同时安装。登录原账号后，请先确认笔记已同步，再移除旧版。",
                    )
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
    parser.add_argument("--macos", type=Path)
    parser.add_argument("--version", required=True)
    parser.add_argument("--android-version-code", type=int, required=True)
    parser.add_argument("--android-next", type=Path)
    parser.add_argument("--android-next-version-code", type=int)
    args = parser.parse_args()
    publish(args.directory, args.android, args.ios, args.version, args.android_version_code, args.macos,
            args.android_next, args.android_next_version_code)
