"""Offline tests for the post executor: one transport call, journaled either way."""
import asyncio
import unittest

from gregory_core.text_post import (ChannelTransport, PostDispatcher, PostExecutor,
                                    run_bounded, snapshot_from_state)


SNAPSHOT = {'current_position': [10.0, 2.0, -3.0]}


class FakeTransport:
    def __init__(self, error=None):
        self.sent = []
        self.error = error

    def send(self, channel, body):
        if self.error is not None:
            raise self.error
        self.sent.append((channel, body))
        return 'message-1'


class AsyncFakeTransport:
    def __init__(self, error=None, value='message-async'):
        self.sent = []
        self.error = error
        self.value = value
        self.closed = False

    async def send(self, channel, body):
        if self.error is not None:
            raise self.error
        self.sent.append((channel, body))
        return self.value


class RealSignatureTransport:
    """Mirrors tools/gregory_discord_text.py:65 — keyword-only reply_to/allowed_mentions."""

    def __init__(self, delay=0.0):
        self.calls = []
        self.delay = delay

    async def send(self, channel, body, *, reply_to, allowed_mentions):
        if self.delay:
            import asyncio
            await asyncio.sleep(self.delay)
        self.calls.append(dict(channel=channel, body=body, reply_to=reply_to,
                               allowed_mentions=allowed_mentions))
        return 'real-1'


class PilotLikeTransport:
    """Mirrors tools/gregory_discord_text.py:66-69, including int(reply_to)."""

    async def send(self, channel, body, *, reply_to, allowed_mentions):
        if allowed_mentions:
            raise ValueError('mentions forbidden')
        reference = dict(message_id=int(reply_to), channel_id=int(channel))
        nonce = int(reply_to)
        return str((reference, nonce))


class FakeTarget:
    def __init__(self):
        self.calls = []

    async def send(self, body, **kwargs):
        self.calls.append(dict(body=body, **kwargs))
        return type('Message', (), {'id': 'm-1'})()


class FakeClient:
    def __init__(self):
        self.target = FakeTarget()

    def get_channel(self, channel_id):
        return self.target


class ExecutorTest(unittest.TestCase):
    def make(self, transport=None, journal=None, channel='test-channel'):
        return PostExecutor(transport or FakeTransport(), channel=channel, journal=journal)

    def test_successful_send_is_journaled(self):
        rows = []
        transport = FakeTransport()
        executor = self.make(transport, journal=lambda kind, row: rows.append((kind, row)))
        outcome = executor.run({'action': 'post', 'kind': 'coordinates'},
                               snapshot=SNAPSHOT, snapshot_at=100.0, now=101.0)
        self.assertEqual(outcome['state'], 'sent')
        self.assertEqual(outcome['receipt'], 'message-1')
        self.assertEqual(transport.sent, [('test-channel', 'Position: 10, 2, -3.')])
        self.assertEqual([kind for kind, _ in rows], ['post_sent'])

    def test_configured_channel_wins_over_the_action(self):
        transport = FakeTransport()
        executor = self.make(transport)
        executor.run({'action': 'post', 'kind': 'coordinates', 'channel': 'elsewhere'},
                     snapshot=SNAPSHOT, snapshot_at=100.0, now=101.0)
        self.assertEqual(transport.sent[0][0], 'test-channel')

    def test_transport_failure_never_raises(self):
        rows = []
        executor = self.make(FakeTransport(error=ConnectionError('no route')),
                             journal=lambda kind, row: rows.append((kind, row)))
        outcome = executor.run({'action': 'post', 'kind': 'coordinates'},
                               snapshot=SNAPSHOT, snapshot_at=100.0, now=101.0)
        self.assertEqual(outcome['state'], 'failed')
        self.assertEqual(outcome['error'], 'ConnectionError')
        self.assertEqual(rows[0][0], 'post_failed')
        self.assertEqual(rows[0][1]['error'], 'ConnectionError')

    def test_refused_payload_is_not_sent(self):
        rows = []
        transport = FakeTransport()
        executor = self.make(transport, journal=lambda kind, row: rows.append((kind, row)))
        outcome = executor.run({'action': 'post', 'kind': 'everything'})
        self.assertEqual(outcome['state'], 'refused')
        self.assertEqual(transport.sent, [])
        self.assertEqual(rows[0][0], 'post_refused')

    def test_stale_coordinates_are_sent_honestly(self):
        transport = FakeTransport()
        executor = self.make(transport)
        executor.run({'action': 'post', 'kind': 'coordinates'},
                     snapshot=SNAPSHOT, snapshot_at=100.0, now=160.0)
        self.assertEqual(transport.sent[0][1], 'position unavailable (60s old)')

    def test_broken_journal_does_not_break_the_turn(self):
        def journal(kind, row):
            raise RuntimeError('journal down')
        transport = FakeTransport()
        executor = self.make(transport, journal=journal)
        outcome = executor.run({'action': 'post', 'kind': 'coordinates'},
                               snapshot=SNAPSHOT, snapshot_at=100.0, now=101.0)
        self.assertEqual(outcome['state'], 'sent')
        self.assertEqual(len(transport.sent), 1)

    def test_transport_without_send_is_rejected(self):
        with self.assertRaises(ValueError):
            PostExecutor(object(), channel='test-channel')

    def test_async_transport_is_not_reported_as_sent(self):
        rows = []
        transport = AsyncFakeTransport()
        executor = self.make(transport, journal=lambda kind, row: rows.append((kind, row)))
        outcome = executor.run({'action': 'post', 'kind': 'coordinates'},
                               snapshot=SNAPSHOT, snapshot_at=100.0, now=101.0)
        self.assertEqual(outcome['state'], 'failed')
        self.assertEqual(outcome['error'], 'AsyncTransportUnsupported')
        self.assertEqual(transport.sent, [])
        self.assertEqual(rows[0][0], 'post_failed')

    def test_arun_awaits_the_transport(self):
        import asyncio
        transport = AsyncFakeTransport()
        executor = self.make(transport)
        outcome = asyncio.run(executor.arun({'action': 'post', 'kind': 'coordinates'},
                                            snapshot=SNAPSHOT, snapshot_at=100.0, now=101.0))
        self.assertEqual(outcome['state'], 'sent')
        self.assertEqual(outcome['receipt'], 'message-async')
        self.assertEqual(transport.sent, [('test-channel', 'Position: 10, 2, -3.')])

    def test_arun_journals_a_failed_await(self):
        import asyncio
        rows = []
        executor = self.make(AsyncFakeTransport(error=ConnectionError('nope')),
                             journal=lambda kind, row: rows.append((kind, row)))
        outcome = asyncio.run(executor.arun({'action': 'post', 'kind': 'coordinates'},
                                            snapshot=SNAPSHOT, snapshot_at=100.0, now=101.0))
        self.assertEqual(outcome['state'], 'failed')
        self.assertEqual(outcome['error'], 'ConnectionError')
        self.assertEqual(rows[0][0], 'post_failed')

    def test_arun_also_handles_a_synchronous_transport(self):
        import asyncio
        transport = FakeTransport()
        outcome = asyncio.run(self.make(transport).arun({'action': 'post', 'kind': 'coordinates'},
                                                      snapshot=SNAPSHOT, snapshot_at=100.0, now=101.0))
        self.assertEqual(outcome['state'], 'sent')
        self.assertEqual(len(transport.sent), 1)

    def test_digit_note_is_dropped_and_the_post_still_goes(self):
        rows = []
        transport = FakeTransport()
        executor = self.make(transport, journal=lambda kind, row: rows.append((kind, row)))
        outcome = executor.run({'action': 'post', 'kind': 'coordinates', 'note': 'platform 4'},
                               snapshot=SNAPSHOT, snapshot_at=100.0, now=101.0)
        self.assertEqual(outcome['state'], 'sent')
        self.assertEqual(transport.sent[0][1], 'Position: 10, 2, -3.')
        self.assertEqual([kind for kind, _ in rows], ['note_dropped', 'post_sent'])

    def test_non_mapping_action_is_refused_not_raised(self):
        rows = []
        transport = FakeTransport()
        executor = self.make(transport, journal=lambda kind, row: rows.append((kind, row)))
        outcome = executor.run('post a summary')
        self.assertEqual(outcome['state'], 'refused')
        self.assertEqual(transport.sent, [])
        self.assertEqual(rows[0][0], 'post_refused')

    def test_adapter_matches_the_real_transport_signature(self):
        import asyncio
        from gregory_core.text_post import AsyncTransportAdapter
        real = RealSignatureTransport()
        executor = self.make(AsyncTransportAdapter(real))
        outcome = asyncio.run(executor.arun({'action': 'post', 'kind': 'coordinates'},
                                            snapshot=SNAPSHOT, snapshot_at=100.0, now=101.0))
        self.assertEqual(outcome['state'], 'sent')
        self.assertEqual(real.calls[0]['reply_to'], None)
        self.assertEqual(real.calls[0]['allowed_mentions'], False)

    def test_run_bounded_turns_a_timeout_into_a_failed_post(self):
        from gregory_core.text_post import AsyncTransportAdapter, run_bounded
        rows = []
        executor = self.make(AsyncTransportAdapter(RealSignatureTransport(delay=5)),
                             journal=lambda kind, row: rows.append((kind, row)))
        outcome = run_bounded(executor, {'action': 'post', 'kind': 'coordinates'},
                              seconds=0.05, snapshot=SNAPSHOT, snapshot_at=100.0, now=101.0)
        self.assertEqual(outcome['state'], 'failed')
        self.assertEqual(outcome['error'], 'Timeout')
        self.assertEqual(rows[0][0], 'post_failed')

    def test_pilot_transport_fails_on_a_none_reference(self):
        import asyncio
        with self.assertRaises(TypeError):
            asyncio.run(PilotLikeTransport().send('1', 'body', reply_to=None, allowed_mentions=False))

    def test_channel_transport_sends_without_a_reference(self):
        import asyncio
        client = FakeClient()
        outcome = asyncio.run(ChannelTransport(client).send('77', 'Position: 1, 2, 3.',
                                                       reply_to=None, allowed_mentions=False))
        self.assertEqual(outcome, 'm-1')
        call = client.target.calls[0]
        self.assertNotIn('reference', call)
        self.assertNotIn('nonce', call)
        self.assertIsNone(call['allowed_mentions'])
        self.assertFalse(call['mention_author'])

    def test_channel_transport_uses_a_reference_when_given_one(self):
        import asyncio
        client = FakeClient()
        asyncio.run(ChannelTransport(client, guild_id=9).send('77', 'body', reply_to='123'))
        call = client.target.calls[0]
        self.assertEqual(call['reference']['message_id'], 123)
        self.assertEqual(call['nonce'], 123)
        self.assertEqual(call['reference']['guild_id'], 9)

    def test_channel_transport_refuses_mentions(self):
        import asyncio
        with self.assertRaises(ValueError):
            asyncio.run(ChannelTransport(FakeClient()).send('77', 'body', allowed_mentions=True))

    def test_channel_transport_refuses_an_unknown_channel(self):
        import asyncio

        class Empty:
            def get_channel(self, channel_id):
                return None

        with self.assertRaises(ConnectionError):
            asyncio.run(ChannelTransport(Empty()).send('77', 'body'))

    def test_dispatcher_returns_pending_and_journals_later(self):
        import time
        rows = []
        executor = self.make(FakeTransport(), journal=lambda kind, row: rows.append(kind))
        dispatcher = PostDispatcher(executor, seconds=5.0)
        try:
            outcome = dispatcher.submit({'action': 'post', 'kind': 'summary'},
                                        snapshot=None, snapshot_at=None, now=0.0,
                                        rows=[{'speaker': 'Connor', 'text': 'go', 'scope': 'voice'}])
            self.assertEqual(outcome['state'], 'pending')
            for _ in range(200):
                if rows:
                    break
                time.sleep(0.01)
            self.assertEqual(rows, ['post_sent'])
        finally:
            dispatcher.close()

    def test_run_bounded_uses_the_callers_loop(self):
        import threading
        loop = asyncio.new_event_loop()
        thread = threading.Thread(target=loop.run_forever, daemon=True)
        thread.start()
        try:
            outcome = run_bounded(self.make(FakeTransport()), {'action': 'post', 'kind': 'coordinates'},
                                  seconds=5.0, loop=loop, snapshot=SNAPSHOT,
                                  snapshot_at=100.0, now=101.0)
        finally:
            loop.call_soon_threadsafe(loop.stop)
            thread.join(2)
            loop.close()
        self.assertEqual(outcome['state'], 'sent')

    def test_snapshot_from_state_reads_raw_telemetry(self):
        snapshot, at = snapshot_from_state({'pos': [1, 2, 3], 'serverTime': 99.5})
        self.assertEqual(snapshot['current_position'], [1, 2, 3])
        self.assertEqual(at, 99.5)

    def test_snapshot_from_state_accepts_a_dict_position(self):
        snapshot, _ = snapshot_from_state({'pos': {'x': 4, 'y': 5, 'z': 6}})
        self.assertEqual(snapshot['current_position'], [4, 5, 6])

    def test_snapshot_from_model_context_has_no_position(self):
        snapshot, at = snapshot_from_state({'activity_options': {}, 'recent': []})
        self.assertEqual(snapshot, {})
        self.assertIsNone(at)

    def test_bad_position_is_refused_not_raised(self):
        transport = FakeTransport()
        outcome = self.make(transport).run({'action': 'post', 'kind': 'coordinates'},
                                          snapshot={'current_position': ['a', 0, 0]},
                                          snapshot_at=100.0, now=101.0)
        self.assertEqual(outcome['state'], 'refused')
        self.assertEqual(transport.sent, [])

    def test_missing_channel_is_rejected(self):
        with self.assertRaises(ValueError):
            PostExecutor(FakeTransport(), channel='')


if __name__ == '__main__':
    unittest.main()
