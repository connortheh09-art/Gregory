"""Offline tests for the supervised lane's post wiring: ask gate + bounded send."""
import asyncio
import sys
import unittest
from pathlib import Path
from types import SimpleNamespace

ROOT = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(ROOT), str(ROOT / 'deployments/oldpc')]

from greg_supervised import post_kinds_for, run_post  # noqa: E402
from gregory_core.text_post import AsyncTransportAdapter, PostExecutor  # noqa: E402

LIVE = {'serverTime': 1000.0}


class FakeTransport:
    def __init__(self, error=None, delay=0.0):
        self.calls = []
        self.error = error
        self.delay = delay

    async def send(self, channel, body, *, reply_to, allowed_mentions):
        if self.delay:
            await asyncio.sleep(self.delay)
        if self.error is not None:
            raise self.error
        self.calls.append(dict(channel=channel, body=body, reply_to=reply_to,
                               allowed_mentions=allowed_mentions))
        return 'sent-1'


def lane(executor=None, rows=(), seconds=5.0):
    return SimpleNamespace(post_executor=executor, post_rows=rows, post_seconds=seconds)


def executor(transport=None):
    return PostExecutor(AsyncTransportAdapter(transport or FakeTransport()), channel='test-channel')


class AskGateTest(unittest.TestCase):
    def test_no_executor_means_no_offer(self):
        self.assertIsNone(post_kinds_for(lane(), {'text': 'Gregory, post a summary'}))

    def test_explicit_ask_offers_both_kinds(self):
        kinds = post_kinds_for(lane(executor()), {'text': 'Gregory, post a summary'})
        self.assertEqual(kinds, ['summary', 'coordinates'])

    def test_idle_talk_is_not_an_ask(self):
        self.assertIsNone(post_kinds_for(lane(executor()),
                                         {'text': 'maybe we should post this at some point'}))

    def test_negated_ask_is_not_an_ask(self):
        self.assertIsNone(post_kinds_for(lane(executor()), {'text': "don't post the summary"}))

    def test_internal_game_turns_never_offer_post(self):
        request = {'text': 'post a summary', 'game_attention': True}
        self.assertIsNone(post_kinds_for(lane(executor()), request))


class RunPostTest(unittest.TestCase):
    def test_no_executor_refuses_instead_of_raising(self):
        outcome = run_post(lane(), {'action': 'post', 'kind': 'summary'}, LIVE)
        self.assertEqual(outcome['state'], 'refused')
        self.assertEqual(outcome['error'], 'no_post_transport')

    def test_summary_post_is_sent_with_no_mentions(self):
        transport = FakeTransport()
        rows = [{'speaker': 'Connor', 'text': 'run the stop test', 'scope': 'voice'}]
        outcome = run_post(lane(executor(transport), rows), {'action': 'post', 'kind': 'summary'}, LIVE)
        self.assertEqual(outcome['state'], 'sent')
        self.assertEqual(transport.calls[0]['body'], 'Connor: run the stop test')
        self.assertEqual(transport.calls[0]['allowed_mentions'], False)

    def test_send_failure_is_a_failed_outcome(self):
        outcome = run_post(lane(executor(FakeTransport(error=ConnectionError('down')))),
                           {'action': 'post', 'kind': 'summary'}, LIVE)
        self.assertEqual(outcome['state'], 'failed')
        self.assertEqual(outcome['error'], 'ConnectionError')

    def test_slow_send_hits_the_deadline(self):
        outcome = run_post(lane(executor(FakeTransport(delay=5)), seconds=0.05),
                           {'action': 'post', 'kind': 'summary'}, LIVE)
        self.assertEqual(outcome['state'], 'failed')
        self.assertEqual(outcome['error'], 'Timeout')

    def test_missing_snapshot_time_refuses_coordinates(self):
        outcome = run_post(lane(executor()), {'action': 'post', 'kind': 'coordinates'}, {})
        self.assertEqual(outcome['state'], 'refused')


if __name__ == '__main__':
    unittest.main()
