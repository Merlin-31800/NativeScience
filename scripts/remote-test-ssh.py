"""Run a deployment command without printing stored SSH credentials.

Usage: python scripts/remote-test-ssh.py path/to/remote-script.sh
Only use against the explicitly authorized test deployment.
"""
from pathlib import Path
import runpy
import sys
import paramiko


def connect():
    cfg = runpy.run_path(str(Path(__file__).with_name('deploy.py')), run_name='nexus_readonly')
    client = paramiko.SSHClient()
    client.load_system_host_keys()
    client.set_missing_host_key_policy(paramiko.AutoAddPolicy())
    client.connect(cfg['HOST'], port=cfg['PORT'], username=cfg['USER'],
                   password=cfg.get('PASSWORD') or cfg.get('PASS'), timeout=15,
                   look_for_keys=False, allow_agent=False)
    return client


if __name__ == '__main__':
    script = Path(sys.argv[1]).read_text(encoding='utf-8-sig')
    with connect() as client:
        stdin, stdout, stderr = client.exec_command('bash -se', timeout=1800)
        stdin.write(script.replace('\r\n', '\n'))
        stdin.channel.shutdown_write()
        for line in stdout:
            print(line, end='', flush=True)
        error = stderr.read().decode()
        if error:
            print(error, file=sys.stderr, end='')
        sys.exit(stdout.channel.recv_exit_status())
