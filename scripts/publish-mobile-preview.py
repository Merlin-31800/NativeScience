"""Build/publish synthetic mobile design preview; --watch updates only that page.

Never publishes the real app's index, secrets, API changes, or user conversations.
"""
import argparse
from datetime import datetime, timezone
import hashlib
import importlib
import json
from pathlib import Path
import posixpath
import subprocess
import time
import os
from uuid import uuid4

root = Path(__file__).resolve().parent.parent
mobile = root / 'apps/mobile'
output = root / '.tmp/mobile-design-preview'


def fingerprint():
    files = list((mobile / 'src').rglob('*.ts')) + list((mobile / 'src').rglob('*.tsx'))
    files += [mobile / 'index.ts', mobile / 'app.config.ts', mobile / 'package.json']
    return hashlib.sha256(b''.join(p.read_bytes() for p in sorted(files))).hexdigest()


def publish():
    version = str(uuid4())
    env = {**os.environ, 'EXPO_PUBLIC_CONTROL_ORIGIN': 'https://117.72.101.76', 'CI': '1'}
    log_path = root / '.tmp/mobile-design-preview-export.log'
    print('Building isolated design preview', flush=True)
    with log_path.open('w', encoding='utf-8') as log:
        subprocess.run(['node', str(mobile / 'node_modules/typescript/bin/tsc'), '--noEmit'], cwd=mobile, env=env, stdout=log, stderr=subprocess.STDOUT, check=True, timeout=60)
        subprocess.run(['node', str(mobile / 'node_modules/expo/bin/cli'), 'export', '--platform', 'web', '--clear', '--output-dir', str(output)], cwd=mobile, env=env, stdout=log, stderr=subprocess.STDOUT, check=True, timeout=150)
    remote_root = '/var/www/nexus-mobile-ip-web'
    with importlib.import_module('remote-test-ssh').connect() as ssh:
        with ssh.open_sftp() as sftp:
            def directory(path):
                if not path.startswith(remote_root):
                    raise RuntimeError('Invalid preview destination')
                try:
                    sftp.stat(path)
                except FileNotFoundError:
                    directory(posixpath.dirname(path))
                    sftp.mkdir(path, 0o755)
            count = 0
            # Upload immutable referenced assets before replacing the preview HTML.
            for file in output.rglob('*'):
                if not file.is_file() or not file.relative_to(output).as_posix().startswith('_expo/'):
                    continue
                target = remote_root + '/' + file.relative_to(output).as_posix()
                directory(posixpath.dirname(target))
                sftp.put(str(file), target)
                sftp.chmod(target, 0o644)
                count += 1
            target = remote_root + '/preview.html'
            html = (output / 'index.html').read_text(encoding='utf-8').replace('</head>', '<meta name="nexus-preview-version" content="' + version + '"></head>')
            with sftp.file(target + '.new', 'w') as file:
                file.write(html)
            sftp.chmod(target + '.new', 0o644)
            sftp.posix_rename(target + '.new', target)
            with sftp.file(remote_root + '/preview-version.json.new', 'w') as file:
                file.write(json.dumps({'version': version, 'publishedAt': datetime.now(timezone.utc).isoformat()}))
            sftp.chmod(remote_root + '/preview-version.json.new', 0o644)
            sftp.posix_rename(remote_root + '/preview-version.json.new', remote_root + '/preview-version.json')
    print('PUBLISHED https://117.72.101.76/preview version=' + version + ' assets=' + str(count), flush=True)


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--watch', action='store_true')
    args = parser.parse_args()
    current = fingerprint()
    publish()
    while args.watch:
        time.sleep(1)
        latest = fingerprint()
        if latest != current:
            time.sleep(1)
            try:
                publish()
                current = latest
            except Exception as error:
                # Failed builds retain the previous functioning preview.
                print('Preview update failed: ' + type(error).__name__, flush=True)
                time.sleep(3)
