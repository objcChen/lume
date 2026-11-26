"""Stage the official Notesnook 3.4.14 web distribution for a local deployment."""
import argparse
import concurrent.futures
import hashlib
import json
from pathlib import Path
import re
import subprocess
import zipfile

BASE = 'https://app.notesnook.com/'
SW_SHA256 = 'edb512742b1df7d2667bbb3393eb6417dac1f9d041f3e4f5cd29759108a5955d'
INDEX_SHA256 = '3e54bf479a947a4283c0f65e47a8c9d9452781729fb7c16c4221e20b680ad7f8'
DESKTOP_ZIP_SHA256 = '46a1656b829218839057a7e5ffe29150ebe8f843864624e927480b18e97ee19d'
HOST = 'https://chenmacbookpro.local'
SERVERS = {key: f'{HOST}:{port}' for key, port in (
    ('AUTH_HOST', 17841), ('API_HOST', 17842), ('SSE_HOST', 17843), ('MONOGRAPH_HOST', 17845))}
ASSET = re.compile(r'''["'(](?:/assets/|assets/|\./)?([A-Za-z0-9_.-]+-[A-Za-z0-9_-]{6,}\.(?:js|css|wasm|png|svg|jpg|jpeg|woff2?|ttf|otf))["')]''')

def sha(data):
    return hashlib.sha256(data).hexdigest()

def fetch(path):
    return subprocess.check_output(['curl', '-fsSL', '--retry', '3', '--connect-timeout', '10',
                                    '--max-time', '180', BASE + path])

def stage(dest, desktop_zip):
    dest.mkdir(mode=0o700, parents=True, exist_ok=True)
    if desktop_zip and sha(desktop_zip.read_bytes()) != DESKTOP_ZIP_SHA256:
        raise ValueError('Desktop release archive checksum mismatch')
    index, service_worker = fetch('index.html'), fetch('service-worker.js')
    if sha(index) != INDEX_SHA256 or sha(service_worker) != SW_SHA256:
        raise ValueError('The official site release has changed. Review release and pin its new checksums.')
    # Embedded renderer and PWA share many content-addressed editor assets.
    archive = zipfile.ZipFile(desktop_zip) if desktop_zip else None
    public = ['favicon.png', 'favicon.svg', 'banner.jpg', 'apple-touch-icon.png', 'pdf.worker.min.js',
              *(f'screenshots/screenshot-{number}.jpg' for number in range(1, 8))]
    declared = {entry['url']: entry['revision'] for entry in
                map(json.loads, re.findall(rb'\{"revision":(?:null|"[^"]+"),"url":"[^"]+"\}', service_worker))}
    pending = (set(public) | set(declared)) - {'index.html'}
    seen = set()
    def copy(path):
        target = dest / path
        urlpath = Path(path)
        if urlpath.is_absolute() or '..' in urlpath.parts:
            raise ValueError(f'Invalid source path {path}')
        if target.is_file():
            data = target.read_bytes()
        else:
            data = None
            if archive and path.startswith('assets/'):
                try:
                    data = archive.read('apps/desktop/build/' + path)
                except KeyError:
                    pass
            if data is None:
                data = fetch(path)
        if data[:16].lower().startswith(b'<!doctype html'):
            raise ValueError('Unexpected HTML returned for ' + path)
        if declared.get(path) and hashlib.md5(data).hexdigest() != declared[path]:
            raise ValueError('Precache revision mismatch for ' + path)
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(data)
        if path.startswith('assets/') and path.endswith(('.js', '.css')):
            return {'assets/' + item for item in ASSET.findall(data.decode())
                    if item not in {'wa-sqlite.wasm', 'wa-sqlite-async.wasm'}}
        return set()
    with concurrent.futures.ThreadPoolExecutor(max_workers=12) as pool:
        while pending:
            print(f'Checking {len(pending)} assets ({len(seen)} previously staged)', flush=True)
            seen.update(pending)
            pending = set().union(*pool.map(copy, sorted(pending))) - seen
    if archive:
        archive.close()
    # Official clients read this setting before initializing the database/HTTP client.
    configure = '<script>localStorage.setItem("serverUrls", ' + json.dumps(json.dumps(SERVERS)) + ');</script>'
    (dest / 'index.html').write_text(index.decode().replace('<head>', '<head>\n    ' + configure, 1))
    health_workers = list((dest / 'assets').glob('network-check.worker-*.js'))
    if len(health_workers) != 1:
        raise ValueError('Expected one network reachability worker.')
    worker = health_workers[0]
    contents = worker.read_text()
    worker.write_text(contents.replace('https://api.notesnook.com/health', SERVERS['API_HOST'] + '/health'))
    # Release the SQLite worker's exclusive OPFS handles when Safari navigates.
    root_bundle = dest / 'assets/root-BRj-2xlG_n3-.js'
    release_factory = ('function RM(t){return new Worker("/assets/sqlite.worker-C_Wvl2Al.js",'
                       '{type:"module",name:t==null?void 0:t.name})}')
    ios_factory = Path(__file__).with_name('ios-sqlite-lifecycle.js').read_text()
    bundle = root_bundle.read_text()
    if release_factory in bundle:
        root_bundle.write_text(bundle.replace(release_factory, ios_factory, 1))
    elif ios_factory not in bundle:
        raise ValueError('Unexpected SQLite worker factory in upstream web release.')
    # Make the service worker replace locally modified files, including on offline-capable clients.
    sw = service_worker.decode().replace(hashlib.md5(index).hexdigest(),
                                        hashlib.md5((dest / 'index.html').read_bytes()).hexdigest())
    for asset in (worker, root_bundle):
        sw = sw.replace('"revision":null,"url":"assets/' + asset.name + '"',
                        '"revision":"' + hashlib.md5(asset.read_bytes()).hexdigest() + '","url":"assets/' + asset.name + '"')
    (dest / 'service-worker.js').write_text(sw)
    print(f'Staged {len(seen)} assets', flush=True)

if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('destination', type=Path)
    parser.add_argument('--desktop-zip', type=Path)
    args = parser.parse_args()
    stage(args.destination, args.desktop_zip)
