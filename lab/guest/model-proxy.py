#!/usr/bin/env python3
"""Narrow model route for the lab (runs in the guest as its own user, outside
the OpenClaw container).

Passes only:
  POST /v1/messages          -> Anthropic, model must equal ALLOWED_MODEL
  GET  /v1/models[/<id>]     -> Anthropic (OpenClaw reads thinking rules there)
  POST /v1/chat/completions  -> OpenAI-compatible upstream (e.g. Ollama),
                                model must equal OPENAI_MODEL
Everything else gets 403. One request runs at a time per upstream. The real key
is read from KEY_FILE and added here; any key the client sends is dropped.
Nothing secret is logged.
"""
import http.client, json, os, sys, threading, time, urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

LISTEN = os.environ.get("LISTEN", "172.17.0.1:8090")
ALLOWED_MODEL = os.environ.get("ALLOWED_MODEL", "claude-sonnet-5-6")
KEY_FILE = os.environ.get("KEY_FILE", "/etc/test-elf-proxy/anthropic.key")
OPENAI_UPSTREAM = os.environ.get("OPENAI_UPSTREAM", "")  # e.g. http://host:11434
OPENAI_MODEL = os.environ.get("OPENAI_MODEL", "")
LOG = os.environ.get("PROXY_LOG", "/var/log/test-elf-proxy/requests.log")
# One request at a time per upstream, so a slow self-hosted call never blocks the other route.
ONE_AT_A_TIME = {"anthropic": threading.Lock(), "openai": threading.Lock()}


def log(entry):
    entry["time"] = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
    with open(LOG, "a") as handle:
        handle.write(json.dumps(entry) + "\n")


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def deny(self, why):
        body = json.dumps({"error": why}).encode()
        self.send_response(403)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)
        log({"path": self.path.split("?")[0], "status": 403, "why": why})

    def do_GET(self):
        path = self.path.split("?")[0]
        if path == "/v1/models" or path.startswith("/v1/models/"):
            return self.forward("anthropic", None, None)
        self.deny("route not allowed")

    def do_POST(self):
        length = int(self.headers.get("content-length") or 0)
        if length > 8_000_000:
            return self.deny("body too large")
        raw = self.rfile.read(length)
        try:
            model = json.loads(raw).get("model")
        except Exception:
            return self.deny("body is not JSON")
        path = self.path.split("?")[0]
        if path == "/v1/messages":
            if model != ALLOWED_MODEL:
                return self.deny(f"model not allowed: {model}")
            return self.forward("anthropic", raw, model)
        if path == "/v1/chat/completions" and OPENAI_UPSTREAM and OPENAI_MODEL:
            if model != OPENAI_MODEL:
                return self.deny(f"model not allowed: {model}")
            return self.forward("openai", raw, model)
        self.deny("route not allowed")

    def forward(self, kind, raw, model):
        if kind == "anthropic":
            host, port, tls, prefix = "api.anthropic.com", 443, True, ""
            headers = {"x-api-key": open(KEY_FILE).read().strip(),
                       "anthropic-version": self.headers.get("anthropic-version", "2023-06-01")}
            beta = self.headers.get("anthropic-beta")
            if beta:
                headers["anthropic-beta"] = beta
        else:
            url = urllib.parse.urlparse(OPENAI_UPSTREAM)
            host, port, tls, prefix = url.hostname, url.port or 80, url.scheme == "https", url.path.rstrip("/")
            headers = {}
        headers["content-type"] = "application/json"
        headers["accept"] = self.headers.get("accept", "application/json")
        started = time.time()
        with ONE_AT_A_TIME[kind]:
            conn = (http.client.HTTPSConnection if tls else http.client.HTTPConnection)(host, port, timeout=1800)
            if kind == "openai":
                # A slow self-hosted model can take longer than a client's
                # header timeout (Node fetch: 300 s). Answer 200 at once and send
                # a space every 30 s while waiting; JSON allows leading spaces.
                # An upstream error then arrives as a 200 whose body is the error.
                self.send_response(200)
                self.send_header("content-type", "application/json")
                self.send_header("transfer-encoding", "chunked")
                self.send_header("connection", "close")
                self.end_headers()
                box = {}
                def call():
                    try:
                        conn.request(self.command, prefix + self.path, body=raw, headers=headers)
                        box["response"] = conn.getresponse()
                    except Exception as error:  # reported to the client as a JSON error body
                        box["error"] = str(error)
                worker = threading.Thread(target=call, daemon=True)
                worker.start()
                while worker.is_alive():
                    worker.join(30)
                    if worker.is_alive():
                        self.wfile.write(b"1\r\n \r\n")
                        self.wfile.flush()
                if "error" in box:
                    body = json.dumps({"error": {"message": "upstream failed: " + box["error"][:200]}}).encode()
                    self.wfile.write(b"%x\r\n%s\r\n0\r\n\r\n" % (len(body), body))
                    log({"kind": kind, "path": self.path.split("?")[0], "model": model, "status": 502,
                         "seconds": round(time.time() - started, 1)})
                    self.close_connection = True
                    return
                upstream = box["response"]
            else:
                conn.request(self.command, prefix + self.path, body=raw, headers=headers)
                upstream = conn.getresponse()
                self.send_response(upstream.status)
                for name in ("content-type", "request-id", "retry-after"):
                    if upstream.getheader(name):
                        self.send_header(name, upstream.getheader(name))
                self.send_header("transfer-encoding", "chunked")
                self.send_header("connection", "close")
                self.end_headers()
            size, tail = 0, b""
            while True:
                chunk = upstream.read1(65536)
                if not chunk:
                    break
                size += len(chunk)
                tail = (tail + chunk)[-4096:]
                self.wfile.write(b"%x\r\n%s\r\n" % (len(chunk), chunk))
                self.wfile.flush()
            self.wfile.write(b"0\r\n\r\n")
            conn.close()
        usage = None
        for marker in (b'"usage":',):
            at = tail.rfind(marker)
            if at >= 0:
                usage = tail[at:at + 300].decode(errors="replace")
        log({"kind": kind, "path": self.path.split("?")[0], "model": model, "status": upstream.status,
             "bytes": size, "seconds": round(time.time() - started, 1), "usage_tail": usage})
        self.close_connection = True

    def log_message(self, *args):
        pass


if __name__ == "__main__":
    host, port = LISTEN.rsplit(":", 1)
    os.makedirs(os.path.dirname(LOG), exist_ok=True)
    ThreadingHTTPServer((host, int(port)), Handler).serve_forever()
