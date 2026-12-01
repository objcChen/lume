"""Configure a staged Lume web client for the single-origin Lume gateway."""

import argparse
from hashlib import md5
import json
from pathlib import Path
import re
from urllib.parse import urlsplit


def configure(public, origin):
    parsed = urlsplit(origin)
    if parsed.scheme != 'https' or parsed.netloc == '' or parsed.path or parsed.username or parsed.query or parsed.fragment:
        raise ValueError('Provide a bare HTTPS origin.')
    urls = {key: origin + path for key, path in {
        'AUTH_HOST': '/_auth', 'API_HOST': '/_sync',
        'SSE_HOST': '/_events', 'MONOGRAPH_HOST': '/_publish',
    }.items()}
    index = public / 'index.html'
    assignment = f'localStorage.setItem("serverUrls", {json.dumps(json.dumps(urls))});'
    html, count = re.subn(
        r'localStorage\.setItem\("serverUrls", "(?:[^"\\]|\\.)*"\);',
        lambda _: assignment,
        index.read_text(), count=1,
    )
    if not count:
        if html.count('<head>') != 1 or 'localStorage.setItem("serverUrls"' in html:
            raise ValueError('Unrecognized web client configuration.')
        html = html.replace('<head>', f'<head><script>{assignment}</script>', 1)
    workers = list((public / 'assets').glob('network-check.worker-*.js'))
    if len(workers) != 1:
        raise ValueError('Expected exactly one network health worker.')
    health = workers[0]
    script, count = re.subn(
        r'https://[^"\s]+/health', urls['API_HOST'] + '/health',
        health.read_text(), count=1,
    )
    if count != 1:
        raise ValueError('The network health worker is missing its health endpoint.')
    cache = public / 'service-worker.js'
    service_worker = cache.read_text()
    for path, contents in [(index, html), (health, script)]:
        asset = path.relative_to(public).as_posix()
        revision = md5(contents.encode()).hexdigest()
        service_worker, count = re.subn(
            rf'"revision":(?:null|"[0-9a-f]+"),"url":"{re.escape(asset)}"',
            f'"revision":"{revision}","url":"{asset}"', service_worker,
        )
        if count != 1:
            raise ValueError(f'Missing precache entry for {asset}.')
    index.write_text(html)
    health.write_text(script)
    cache.write_text(service_worker)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('public', type=Path)
    parser.add_argument('origin')
    args = parser.parse_args()
    configure(args.public, args.origin)
