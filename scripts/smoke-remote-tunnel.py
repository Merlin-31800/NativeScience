"""Keep private SSH forwards alive while running the real deployed-stack smoke."""
import importlib
import os
import re
from pathlib import Path
import select
import socketserver
import subprocess
import threading

connect = importlib.import_module('remote-test-ssh').connect


def handler(transport, port):
    class Forward(socketserver.BaseRequestHandler):
        def handle(self):
            channel = transport.open_channel('direct-tcpip', ('127.0.0.1', port), self.request.getpeername())
            try:
                while True:
                    ready, _, _ = select.select([self.request, channel], [], [], 30)
                    for source in ready:
                        data = source.recv(65536)
                        if not data:
                            return
                        (channel if source is self.request else self.request).sendall(data)
            finally:
                channel.close()
    return Forward


if __name__ == '__main__':
    with connect() as ssh:
        servers = []
        try:
            host_smoke = os.environ.get('NEXUS_DEPLOYED_HOST_SMOKE') == '1'
            forwards = [(19880, 18080), (19825, 18025), (19843, 443)]
            if host_smoke and os.environ.get('NEXUS_SMOKE_SSH_DNS') == '1':
                forwards.append((443, 443))
            for local, remote in forwards:
                server = socketserver.ThreadingTCPServer(('127.0.0.1', local), handler(ssh.get_transport(), remote))
                server.daemon_threads = True
                servers.append(server)
                threading.Thread(target=server.serve_forever, daemon=True).start()
            env = os.environ.copy()
            if not env.get('NEXUS_SMOKE_ORIGIN'):
                _, stdout, stderr = ssh.exec_command("python3 -c \"from pathlib import Path; print(next(line.split('=',1)[1] for line in Path('/opt/nexus-mobile-test/deploy/remote/.env').read_text().splitlines() if line.startswith('PUBLIC_ORIGIN=')))\"")
                public_origin = stdout.read().decode().strip()
                if stdout.channel.recv_exit_status() or not public_origin.startswith('https://'):
                    raise RuntimeError('Cannot read configured public origin')
                env['NEXUS_SMOKE_ORIGIN'] = public_origin
            host_report = env.get('NEXUS_SMOKE_HOST_REPORT', 'deployed-remote-host')
            if not re.fullmatch(r'[a-z0-9-]+', host_report):
                raise ValueError('Invalid smoke report name')
            command = ['node', str(Path(__file__).with_name('test-agent-host.mjs')), '', host_report] if host_smoke else ['node', str(Path(__file__).with_name('smoke-remote-deployment.mjs'))]
            if env.get('NEXUS_SMOKE_ACCOUNT_OUTPUT'):
                command = ['node', str(Path(__file__).with_name('prepare-remote-test-account.mjs')), env['NEXUS_SMOKE_ACCOUNT_OUTPUT']]
            result = subprocess.run(command, timeout=330 if host_smoke else 180, env=env)
        finally:
            for server in servers:
                server.shutdown()
                server.server_close()
        raise SystemExit(result.returncode)
