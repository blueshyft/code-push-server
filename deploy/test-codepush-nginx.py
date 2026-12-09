"""Check the CodePush route split against a loopback-only Nginx."""

import http.client
import http.server
import pathlib
import re
import shutil
import socket
import subprocess
import tempfile
import threading
import time


class SlowUpstream(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        self.reply(b'ok')

    def do_POST(self):
        data = self.rfile.read(int(self.headers.get('Content-Length', '0')))
        self.reply(str(len(data)).encode())

    def reply(self, data):
        time.sleep(1.6)
        try:
            self.send_response(200)
            self.send_header('Content-Length', str(len(data)))
            self.end_headers()
            self.wfile.write(data)
        except (BrokenPipeError, ConnectionResetError):
            pass

    def log_message(self, *_args):
        pass


def main():
    site = pathlib.Path(__file__).with_name('nginx-codepush-api.site.conf').read_text()
    http_scope, _, tls = site.split('\nserver {')
    assert 'proxy_read_timeout 300s;' in tls
    assert 'client_max_body_size 210m;' in tls
    assert 'proxy_request_buffering off;' in tls
    nginx = shutil.which('nginx')
    assert nginx, 'nginx is required for this integration test'

    with tempfile.TemporaryDirectory() as directory, http.server.ThreadingHTTPServer(
        ('127.0.0.1', 0), SlowUpstream
    ) as upstream:
        root = pathlib.Path(directory)
        with socket.socket() as unused:
            unused.bind(('127.0.0.1', 0))
            frontend = unused.getsockname()[1]
        body = re.sub(r'(?m)^\s*(?:ssl_certificate(?:_key)?|ssl_dhparam|include|access_log)\b.*$', '', tls)
        body = body.replace('listen 443 ssl;', f'listen 127.0.0.1:{frontend};')
        body = body.replace('127.0.0.1:3000', f'127.0.0.1:{upstream.server_port}')
        body = body.replace('proxy_read_timeout 30s;', 'proxy_read_timeout 1s;')
        config = root / 'nginx.conf'
        config.write_text(f'pid {root}/nginx.pid;\nerror_log {root}/error.log;\n'
                          'events {}\nhttp {' + http_scope + '\nserver {' + body + '\n}')
        args = [nginx, '-p', str(root) + '/', '-c', str(config)]
        subprocess.run(args + ['-t'], check=True, capture_output=True)
        threading.Thread(target=upstream.serve_forever, daemon=True).start()
        proc = subprocess.Popen(args + ['-g', 'daemon off;'], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        try:
            for _ in range(30):
                try:
                    with socket.create_connection(('127.0.0.1', frontend), timeout=0.2):
                        break
                except OSError:
                    time.sleep(0.1)
            else:
                raise RuntimeError('Test Nginx did not start')

            def request(method, path, payload=None):
                conn = http.client.HTTPConnection('127.0.0.1', frontend, timeout=7)
                try:
                    conn.request(method, path, payload)
                    response = conn.getresponse()
                    return response.status, response.read()
                finally:
                    conn.close()

            for route in ('/updateCheck', '/v0.1/public/codepush/update_check', '/apps/example/deployments'):
                assert request('GET', route)[0] == 504, route
            payload = b'x' * (512 * 1024)
            path = '/apps/example/deployments/Staging/release'
            assert request('POST', path, payload) == (200, str(len(payload)).encode())
            print('Update checks and deployment metadata timed out; the slow release upload passed.')
        finally:
            proc.terminate()
            proc.wait(timeout=10)
            upstream.shutdown()


if __name__ == '__main__':
    main()
