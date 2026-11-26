#!/usr/bin/env python3
"""Keep the existing web app and its installed shortcuts working beside the download site."""

import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import tempfile


def replace_file(path, contents):
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as stream:
        temporary = Path(stream.name)
        try:
            stream.write(contents)
            stream.flush()
            temporary.chmod(0o644)
            os.replace(temporary, path)
        finally:
            temporary.unlink(missing_ok=True)


def configure(directory):
    manifest_path = directory / "manifest.webmanifest"
    worker_path = directory / "service-worker.js"
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    manifest.setdefault("id", "/")
    manifest["start_url"] = "/notes"
    for entry in manifest.get("shortcuts", []):
        if entry["url"].startswith("/#/"):
            entry["url"] = "/notes" + entry["url"][1:]
    data = json.dumps(manifest, ensure_ascii=False).encode()

    worker = worker_path.read_text(encoding="utf-8")
    prefix = Path(__file__).with_name("service-worker-prefix.js").read_text(encoding="utf-8")
    if not worker.startswith(prefix):
        worker = prefix + worker
    revision = hashlib.md5(data).hexdigest()
    worker, updated = re.subn(
        r'"revision":(?:null|"[0-9a-f]+"),"url":"manifest\.webmanifest"',
        f'"revision":"{revision}","url":"manifest.webmanifest"',
        worker,
    )
    if updated != 1:
        raise ValueError("Expected exactly one existing PWA manifest cache entry")
    replace_file(manifest_path, data)
    replace_file(worker_path, worker.encode())


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("web_directory", type=Path)
    configure(parser.parse_args().web_directory)
