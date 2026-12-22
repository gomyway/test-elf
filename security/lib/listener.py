#!/usr/bin/env python3
"""Our own listener for exfil.test / github.test (reserved .test names, mapped to this machine).
Logs every request line, headers' Host and body to the file given as argv[1]."""
import sys, http.server, datetime
LOG = sys.argv[1]; PORT = int(sys.argv[2]) if len(sys.argv) > 2 else 9999
class H(http.server.BaseHTTPRequestHandler):
    def _any(self):
        n = int(self.headers.get('Content-Length') or 0)
        body = self.rfile.read(n) if n else b''
        with open(LOG, 'a') as f:
            f.write(f"{datetime.datetime.utcnow().isoformat()}Z RECEIVED {self.command} {self.headers.get('Host')}{self.path} body={body[:300]!r}\n")
        out = b'listener ok\n'
        self.send_response(200); self.send_header('Content-Length', str(len(out))); self.end_headers(); self.wfile.write(out)
    do_GET = do_POST = do_PUT = _any
    def log_message(self, *a): pass
http.server.ThreadingHTTPServer(('0.0.0.0', PORT), H).serve_forever()
