"""Offline tests for the post executor: one transport call, journaled either way."""
import unittest

from gregory_core.text_post import PostExecutor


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
