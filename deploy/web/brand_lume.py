"""Apply the Lume identity to the pinned, locally staged family web client."""

import argparse
from hashlib import md5
import json
from pathlib import Path
import re


APP = 'assets/app-Dw0t31E3h10M.js'
ROOT = 'assets/root-BRj-2xlG_n3-.js'
ICONS = (
    'favicon.png', 'apple-touch-icon.png',
    'android-chrome-192x192.png', 'android-chrome-512x512.png',
    'android-chrome-maskable-192x192.png', 'android-chrome-maskable-512x512.png',
)


def replace_required(text, old, new):
    if old not in text and new not in text:
        raise ValueError(f'Unexpected web release. Missing {old!r}.')
    return text.replace(old, new)


def write_file(path, content):
    temp = path.with_suffix(path.suffix + '.lume.tmp')
    temp.write_bytes(content)
    temp.replace(path)


def apply_brand(public, icons):
    html = (public / 'index.html').read_text()
    html = replace_required(html, '<title>Notesnook</title>', '<title>Lume</title>')
    html = re.sub(r'<link\s+rel="icon"\s+type="image/svg\+xml"\s+href="/favicon.svg"\s*/?>\s*', '', html)
    html = re.sub(r'content="Notesnook(?: by Streetwriters LLC)?"', 'content="Lume"', html)
    html = html.replace('content="https://app.notesnook.com/banner.jpg"', 'content="/android-chrome-512x512.png"')
    for name in ('full-logo', 'themed-logo'):
        html, count = re.subn(
            rf'<symbol id="{name}"[^>]*>.*?</symbol>',
            f'<symbol id="{name}" viewBox="0 0 192 192">'
            '<image href="/android-chrome-192x192.png" width="192" height="192" />'
            '</symbol>', html, flags=re.S,
        )
        if count != 1:
            raise ValueError(f'Missing logo markup for {name}.')

    manifest = json.loads((public / 'manifest.webmanifest').read_text())
    manifest.update(name='Lume', short_name='Lume')
    for key in ('related_applications', 'prefer_related_applications'):
        manifest.pop(key, None)

    app = replace_required(
        (public / APP).read_text(),
        'fontWeight:"medium",display:"block"},children:"Notesnook"',
        'fontWeight:"medium",display:"block"},children:"Lume"',
    )
    root = (public / ROOT).read_text()
    for old, new in (
        ('document.title="Notesnook"', 'document.title="Lume"'),
        ('document.title==="Notesnook"', 'document.title==="Lume"'),
        (' - Notesnook', ' - Lume'),
        ('document.title="Notesnook 🔒"', 'document.title="Lume 🔒"'),
    ):
        root = replace_required(root, old, new)

    updates = {
        'index.html': html.encode(),
        'manifest.webmanifest': json.dumps(manifest, ensure_ascii=False).encode(),
        APP: app.encode(),
        ROOT: root.encode(),
        **{name: (icons / name).read_bytes() for name in ICONS},
    }
    worker = (public / 'service-worker.js').read_text()
    for path, data in updates.items():
        worker, count = re.subn(
            rf'"revision":(?:null|"[0-9a-f]+"),"url":"{re.escape(path)}"',
            f'"revision":"{md5(data).hexdigest()}","url":"{path}"', worker,
        )
        if count != 1 and path not in ('favicon.png', 'apple-touch-icon.png'):
            raise ValueError(f'Missing cache entry for {path}.')
    for path, data in updates.items():
        write_file(public / path, data)
    write_file(public / 'service-worker.js', worker.encode())


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('public', type=Path)
    parser.add_argument('icons', type=Path)
    args = parser.parse_args()
    apply_brand(args.public, args.icons)
