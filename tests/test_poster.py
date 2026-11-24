"""Offline tests for the loopback poster and its bridge-side transport."""
import json
import sys
import threading
import unittest
import urllib.error
import urllib.request
from http.server import ThreadingHTTPServer
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(ROOT), str(ROOT / 'tools')]

import gregory_poster as poster  # noqa: E402
from gregory_core.text_post import HttpPostTransport, PostExecutor  # noqa: E402

TOKEN = 'bot-token'
SECRET = 'shared-secret'
CHANNEL = '123456789'


class FakeResponse:
    def __init__(self, payload=b'{"id": "m-42"}', status=200):
        self.payload = payload
        self.status = status

    def read(self):
        return self.payload

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False


class PostMessageTest(unittest.TestCase):
    def setUp(self):
        self.requests = []

        def opener(request, timeout=None):
            self.requests.append((request, timeout))
            return FakeResponse()

        self.opener = opener

    def test_sends_content_with_mentions_parsed_empty(self):
        message_id = poster.post_message(CHANNEL, 'Position: 1, 2, 3.', token=TOKEN, opener=self.opener)
        self.assertEqual(message_id, 'm-42')
        request, timeout = self.requests[0]
        payload = json.loads(request.data.decode('utf8'))
        self.assertEqual(payload['content'], 'Position: 1, 2, 3.')
        self.assertEqual(payload['allowed_mentions'], {'parse': []})
        self.assertNotIn('reference', payload)
        self.assertIn('/channels/%s/messages' % CHANNEL, request.full_url)
        self.assertEqual(request.get_header('Authorization'), 'Bot ' + TOKEN)
        self.assertEqual(timeout, 4.0)

    def test_empty_body_is_refused(self):
        with self.assertRaises(poster.Refused):
            poster.post_message(CHANNEL, '   ', token=TOKEN, opener=self.opener)

    def test_oversize_body_is_refused(self):
        with self.assertRaises(poster.Refused):
            poster.post_message(CHANNEL, 'x' * (poster.MAX_BODY + 1), token=TOKEN, opener=self.opener)

    def test_http_error_passes_the_status_through(self):
        def failing(request, timeout=None):
            raise urllib.error.HTTPError(request.full_url, 429, 'slow down', {}, None)

        with self.assertRaises(poster.Refused) as raised:
            poster.post_message(CHANNEL, 'hello', token=TOKEN, opener=failing)
        self.assertEqual(raised.exception.status, 429)

    def test_unreachable_discord_is_a_503(self):
        def failing(request, timeout=None):
            raise urllib.error.URLError('refused')

        with self.assertRaises(poster.Refused) as raised:
            poster.post_message(CHANNEL, 'hello', token=TOKEN, opener=failing)
        self.assertEqual(raised.exception.status, 503)


class RateLimiterTest(unittest.TestCase):
    def test_one_post_per_interval(self):
        now = [0.0]
        limiter = poster.RateLimiter(interval=5.0, clock=lambda: now[0])
        self.assertTrue(limiter.allow())
        now[0] = 1.0
        self.assertFalse(limiter.allow())
        now[0] = 5.0
        self.assertTrue(limiter.allow())


class HandlerTest(unittest.TestCase):
    """One real loopback server on an ephemeral port; no Discord call leaves the box."""

    def setUp(self):
        self.posted = []
        config = dict(secret=SECRET, channel=CHANNEL, token=TOKEN)

        def fake_poster(channel, body, *, token):
            self.posted.append((channel, body))
            return 'm-1'

        self.server = ThreadingHTTPServer(('127.0.0.1', 0),
                                          poster.make_handler(config, poster.RateLimiter(interval=0.0),
                                                              poster=fake_poster))
        self.port = self.server.server_address[1]
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(2)

    def call(self, body, secret=SECRET, path='/post'):
        request = urllib.request.Request(
            'http://127.0.0.1:%d%s' % (self.port, path),
            data=json.dumps(body).encode('utf8'), method='POST',
            headers={'Content-Type': 'application/json', 'X-Poster-Secret': secret})
        try:
            with urllib.request.urlopen(request, timeout=5) as response:
                return response.status, json.loads(response.read().decode('utf8'))
        except urllib.error.HTTPError as error:
            return error.code, json.loads(error.read().decode('utf8'))

    def test_post_succeeds_with_the_secret(self):
        status, payload = self.call({'body': 'hello', 'channel': '999'})
        self.assertEqual(status, 200)
        self.assertEqual(payload['message_id'], 'm-1')
        self.assertEqual(self.posted, [(CHANNEL, 'hello')])

    def test_channel_in_the_request_is_ignored(self):
        self.call({'body': 'hello', 'channel': '999'})
        self.assertEqual(self.posted[0][0], CHANNEL)

    def test_bad_secret_is_refused(self):
        status, _ = self.call({'body': 'hello'}, secret='wrong')
        self.assertEqual(status, 403)
        self.assertEqual(self.posted, [])

    def test_unknown_path_is_refused(self):
        status, _ = self.call({'body': 'hello'}, path='/other')
        self.assertEqual(status, 404)

    def test_empty_body_is_refused_by_the_poster(self):
        status, _ = self.call({'body': '   '})
        self.assertEqual(status, 400)


class HttpPostTransportTest(unittest.TestCase):
    def test_non_loopback_url_is_rejected(self):
        with self.assertRaises(ValueError):
            HttpPostTransport('https://discord.com/api/post', SECRET)

    def test_secret_is_required(self):
        with self.assertRaises(ValueError):
            HttpPostTransport('http://127.0.0.1:18668/post', '')

    def test_timeout_must_fit_the_budget(self):
        with self.assertRaises(ValueError):
            HttpPostTransport('http://127.0.0.1:18668/post', SECRET, timeout=30)

    def test_send_relays_the_body_and_returns_the_id(self):
        seen = []

        def opener(request, timeout=None):
            seen.append((json.loads(request.data.decode('utf8')),
                         request.headers.get('X-poster-secret'), timeout))
            return FakeResponse(b'{"message_id": "m-42"}')

        transport = HttpPostTransport('http://127.0.0.1:18668/post', SECRET, timeout=2.0, opener=opener)
        self.assertEqual(transport.send('ignored', 'hello'), 'm-42')
        self.assertEqual(seen[0][0], {'body': 'hello'})
        self.assertEqual(seen[0][1], SECRET)
        self.assertEqual(seen[0][2], 2.0)

    def test_refused_connection_becomes_a_failed_post(self):
        def opener(request, timeout=None):
            raise urllib.error.URLError(ConnectionRefusedError('refused'))

        transport = HttpPostTransport('http://127.0.0.1:18668/post', SECRET, timeout=2.0, opener=opener)
        executor = PostExecutor(transport, channel='ignored')
        outcome = executor.run({'action': 'post', 'kind': 'summary'},
                               rows=[{'speaker': 'Connor', 'text': 'go', 'scope': 'voice'}])
        self.assertEqual(outcome['state'], 'failed')
        self.assertEqual(outcome['error'], 'URLError')


if __name__ == '__main__':
    unittest.main()
