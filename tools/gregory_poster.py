#!/usr/bin/env python3
"""Loopback Discord poster: REST only, no gateway, no Core.

One endpoint. The channel comes from config and any channel in the request is
ignored, so a caller cannot aim a post anywhere else. The shared secret comes
from the environment and must arrive as a header; without it, nothing posts.

Reads nothing, writes nothing but the message, never touches core_root.
"""
import hmac
import json
import os
import sys
import threading
import time
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

API = 'https://discord.com/api/v10/channels/%s/messages'
MAX_BODY = 2000
MIN_INTERVAL = 5.0
POSTER_TIMEOUT = 2.5
SECRET_HEADER = 'X-Poster-Secret'


class Refused(Exception):
    def __init__(self, status, reason):
        super().__init__(reason)
        self.status = status
        self.reason = reason


class RateLimiter:
    def __init__(self, interval=MIN_INTERVAL, clock=time.monotonic):
        self.interval = float(interval)
        self.clock = clock
        self._last = None
        self._lock = threading.Lock()

    def allow(self):
        with self._lock:
            now = self.clock()
            if self._last is not None and now - self._last < self.interval:
                return False
            self._last = now
            return True


def check_body(body):
    if not isinstance(body, str) or not body.strip():
        raise Refused(400, 'empty body')
    if len(body) > MAX_BODY:
        raise Refused(400, 'body over %d characters' % MAX_BODY)
    return body


def post_message(channel, body, *, token, opener=urllib.request.urlopen, timeout=POSTER_TIMEOUT):
    """POST one message. Never sends a reference; mentions are always parsed empty."""
    check_body(body)
    payload = json.dumps({'content': body, 'allowed_mentions': {'parse': []}}).encode('utf8')
    request = urllib.request.Request(API % channel, data=payload, method='POST', headers={
        'Authorization': 'Bot ' + token,
        'Content-Type': 'application/json',
        'User-Agent': 'GregoryPoster (loopback, 1.0)',
    })
    try:
        with opener(request, timeout=timeout) as response:
            raw = response.read().decode('utf8')
            status = getattr(response, 'status', 200)
    except urllib.error.HTTPError as error:
        raise Refused(error.code, 'discord returned %s' % error.code) from error
    except urllib.error.URLError as error:
        raise Refused(503, 'discord unreachable: %s' % error.reason) from error
    if not 200 <= status < 300:
        raise Refused(status, 'discord returned %s' % status)
    try:
        return json.loads(raw).get('id') or ''
    except ValueError:
        return ''


def make_handler(config, limiter, poster=post_message):
    secret = config['secret']
    secret_bytes = str(secret).encode('utf8', 'replace')
    channel = config['channel']
    token = config['token']

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def _reply(self, status, payload):
            body = json.dumps(payload).encode('utf8')
            self.send_response(status)
            self.send_header('Content-Type', 'application/json')
            self.send_header('Content-Length', str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def do_POST(self):
            if self.path != '/post':
                return self._reply(404, dict(error='not found'))
            got = self.headers.get(SECRET_HEADER, '').encode('utf8', 'replace')
            if not hmac.compare_digest(got, secret_bytes):
                return self._reply(403, dict(error='bad secret'))
            try:
                length = int(self.headers.get('Content-Length') or 0)
            except (TypeError, ValueError):
                return self._reply(400, dict(error='bad length'))
            if length <= 0 or length > 8192:
                return self._reply(400, dict(error='bad length'))
            try:
                payload = json.loads(self.rfile.read(length).decode('utf8'))
            except (ValueError, UnicodeDecodeError):
                return self._reply(400, dict(error='bad json'))
            if not isinstance(payload, dict):
                return self._reply(400, dict(error='body must be an object'))
            try:
                body = check_body(payload.get('body'))
            except Refused as error:
                return self._reply(error.status, dict(error=error.reason))
            if not limiter.allow():
                return self._reply(429, dict(error='rate limited'))
            try:
                message_id = poster(channel, body, token=token)
            except Refused as error:
                return self._reply(error.status, dict(error=error.reason))
            return self._reply(200, dict(message_id=message_id))

    return Handler


def main(argv):
    host = '127.0.0.1'
    port = int(argv[1]) if len(argv) > 1 else 18668
    channel = os.environ.get('POSTER_CHANNEL') or ''
    token = os.environ.get('POSTER_TOKEN') or ''
    secret = os.environ.get('POSTER_SECRET') or ''
    if not (channel.isdigit() and token and secret):
        print('poster needs POSTER_CHANNEL, POSTER_TOKEN and POSTER_SECRET', file=sys.stderr)
        return 2
    server = ThreadingHTTPServer((host, port), make_handler(
        dict(secret=secret, channel=channel, token=token), RateLimiter()))
    print(json.dumps(dict(listening='http://%s:%d/post' % (host, port), channel=channel)), flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()
    return 0


if __name__ == '__main__':
    raise SystemExit(main(sys.argv))
