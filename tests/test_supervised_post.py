"""Offline tests for the supervised lane's post wiring: ask gate + bounded send."""
import asyncio
import sys
import threading
import time
import unittest
from collections import deque
from pathlib import Path
from types import SimpleNamespace
from urllib.error import URLError

ROOT = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(ROOT), str(ROOT / 'deployments/oldpc')]

from greg_supervised import (CoreGameAuthority, SupervisedLane, next_turn_priority,  # noqa: E402
                               post_event,
                               post_kinds_for, post_note, post_rows, run_post)
from gregory_core.text_post import AsyncTransportAdapter, PostDispatcher, PostExecutor  # noqa: E402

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



class PostRowsTest(unittest.TestCase):
    """The summary source: scope is tagged where the turn is written."""

    def recorded(self, **overrides):
        """The exact dict the lane appends for a chat turn."""
        row = dict(user='where are you', reply='north tower', scope='voice',
                   qualification=None)
        row.update(overrides)
        return row

    def test_a_recorded_turn_becomes_two_rows(self):
        rows = post_rows([self.recorded()])
        self.assertEqual(rows, [dict(speaker='Connor', text='where are you', scope='voice', owner=False),
                                dict(speaker='Gregory', text='north tower', scope='voice')])

    def published(self, request, say='hi', success=True):
        """Call the real published() with only the state it touches."""
        lane = SimpleNamespace(
            dialogue=deque(maxlen=8), lock=threading.Lock(), tracker=None,
            _retire_turn=lambda row, state: None,
            _resolve_voice_input=lambda request, replied: None,
            _queue_import=lambda trace: None)
        SupervisedLane.published(lane, dict(request=request, say=say), success)
        return list(lane.dialogue)

    def test_a_voice_turn_is_tagged_voice(self):
        entry = self.published(dict(kind='chat', text='hey', voice_metadata=dict(request_id='r1')))[0]
        self.assertEqual(entry['scope'], 'voice')

    def test_typed_in_game_chat_is_tagged_game(self):
        entry = self.published(dict(kind='chat', text='hello'))[0]
        self.assertEqual(entry['scope'], 'game')

    def test_game_attention_turns_are_not_recorded(self):
        self.assertEqual(self.published(dict(kind='chat', text='x', game_attention=True)), [])

    def test_inbox_claims_are_not_recorded(self):
        self.assertEqual(self.published(dict(kind='chat', text='x', inbox_voice_claim=True)), [])

    def test_an_entry_without_a_scope_is_dropped_not_guessed(self):
        self.assertEqual(post_rows([dict(user='hi', reply='hello')]), [])

    def test_an_unknown_scope_is_dropped(self):
        self.assertEqual(post_rows([self.recorded(scope='dm')]), [])

    def test_empty_reply_is_skipped(self):
        rows = post_rows([self.recorded(reply='')])
        self.assertEqual([row['speaker'] for row in rows], ['Connor'])

    def test_non_mapping_entries_are_skipped(self):
        self.assertEqual(post_rows([None, 'x', 3]), [])

    def test_whitespace_is_collapsed(self):
        rows = post_rows([self.recorded(user='  two   words ', reply='')])
        self.assertEqual(rows[0]['text'], 'two words')

    def test_rows_survive_the_summary_allowlist(self):
        from gregory_core.text_post import summary_body
        body = summary_body(post_rows([self.recorded(user='go north', reply='moving')]))
        self.assertEqual(body, 'Connor: go north\nGregory: moving')

    def test_typed_in_game_chat_is_tagged_game(self):
        rows = post_rows([self.recorded(scope='game')])
        self.assertEqual([row['scope'] for row in rows], ['game', 'game'])

    def test_the_configured_owner_name_is_used(self):
        rows = post_rows([self.recorded()], owner_name='Sam')
        self.assertEqual(rows[0]['speaker'], 'Sam')

    def test_empty_dialogue_records_nothing(self):
        from gregory_core.text_post import NOTHING_RECORDED, summary_body
        self.assertEqual(summary_body(post_rows([])), NOTHING_RECORDED)


class TurnPriorityTest(unittest.TestCase):
    """Voice outranks owner text; both hold the agenda back."""

    def test_voice_wins(self):
        rows = [dict(kind='chat', text='hi', owner_text=True),
                dict(kind='chat', text='hey', voice_metadata=dict(request_id='r1'))]
        self.assertEqual(next_turn_priority(rows), 'voice')

    def test_owner_text_is_next(self):
        self.assertEqual(next_turn_priority([dict(kind='chat', text='hi', owner_text=True)]), 'text')

    def test_discord_text_source_counts(self):
        self.assertEqual(next_turn_priority([dict(kind='chat', text='hi', text_source='discord')]), 'text')

    def test_game_attention_does_not_hold_the_agenda(self):
        self.assertEqual(next_turn_priority([dict(kind='chat', text='x', game_attention=True)]), None)

    def test_inbox_claims_do_not_hold_the_agenda(self):
        self.assertEqual(next_turn_priority([dict(kind='chat', text='x', inbox_voice_claim=True)]), None)

    def test_sensors_and_junk_are_ignored(self):
        self.assertEqual(next_turn_priority([None, 'x', dict(kind='sensor')]), None)


class PostEventTest(unittest.TestCase):
    """The next turn learns the outcome, never the body."""

    def test_sent_outcome_becomes_an_event(self):
        event = post_event(dict(state='sent', channel='c1', body='secret text', receipt='m-9'))
        self.assertEqual(event, dict(kind='post_sent', channel='c1', error=''))
        self.assertNotIn('body', event)

    def test_failed_outcome_carries_the_error(self):
        event = post_event(dict(state='failed', error='URLError', channel='c1'))
        self.assertEqual(event['kind'], 'post_failed')
        self.assertEqual(event['error'], 'URLError')

    def test_missing_outcome_is_unknown(self):
        self.assertEqual(post_event(None)['kind'], 'post_unknown')

    def test_refused_outcome_is_named(self):
        self.assertEqual(post_event(dict(state='refused', error='no_snapshot'))['kind'], 'post_refused')


class PollHandoffTest(unittest.TestCase):
    """poll() must carry the outcome, or the event never leaves the lane."""

    class Future:
        def __init__(self, answer):
            self.answer = answer

        def done(self):
            return True

        def result(self):
            return self.answer

    def lane(self, answer):
        return SimpleNamespace(
            force_pending=None, future=self.Future(answer),
            request=dict(kind='chat', generation=1), generation=1,
            ready=None, log=lambda *args: None)

    def test_poll_copies_post_outcome_into_ready(self):
        outcome = dict(state='sent', channel='c1', error='')
        lane = self.lane(dict(say='hi', post_outcome=outcome))
        SupervisedLane.poll(lane)
        self.assertEqual(lane.ready['post_outcome'], outcome)

    def test_poll_without_an_outcome_still_works(self):
        lane = self.lane(dict(say='hi'))
        SupervisedLane.poll(lane)
        self.assertIsNone(lane.ready['post_outcome'])


class WaitingWindowTest(unittest.TestCase):
    """A finished but unspoken turn still holds the agenda."""

    def lane(self, **state):
        base = dict(queue=deque(), request=None, ready=None, lock=threading.Lock())
        base.update(state)
        return SimpleNamespace(**base)

    def test_ready_voice_turn_counts_as_waiting(self):
        lane = self.lane(ready=dict(request=dict(kind='chat', text='x', voice_metadata=dict(request_id='r1'))))
        self.assertTrue(SupervisedLane.owner_turn_waiting(lane))

    def test_ready_game_attention_turn_does_not_count(self):
        lane = self.lane(ready=dict(request=dict(kind='chat', text='x', game_attention=True)))
        self.assertFalse(SupervisedLane.owner_turn_waiting(lane))

    def test_idle_lane_is_not_waiting(self):
        self.assertFalse(SupervisedLane.owner_turn_waiting(self.lane()))


class RecordingAuthority:
    """Stands in for CoreGameAuthority: records what the lane told the next turn."""

    def __init__(self, error=None):
        self.calls = []
        self.error = error

    def note(self, state, kind, **fields):
        if self.error:
            raise self.error
        self.calls.append((kind, fields))


class SyncTransport:
    def __init__(self, error=None):
        self.error = error
        self.calls = []

    def send(self, channel, body):
        if self.error:
            raise self.error
        self.calls.append((channel, body))
        return 'm-1'


def post_state():
    return dict(pos=[1, 2, 3], serverTime=time.time())


class PostNoteTest(unittest.TestCase):
    """The real outcome reaches the next turn, not the 'pending' placeholder."""

    def test_pending_is_not_recorded(self):
        authority = RecordingAuthority()
        lane = SimpleNamespace(game_authority=authority)
        post_note(lane, post_state(), dict(state='pending', channel='c1'))
        self.assertEqual(authority.calls, [])

    def test_sync_path_records_post_sent(self):
        authority = RecordingAuthority()
        lane = SimpleNamespace(post_executor=PostExecutor(SyncTransport(), channel='c1'),
                               post_rows=(), post_seconds=5.0, game_authority=authority)
        outcome = run_post(lane, dict(action='post', kind='summary'), post_state())
        self.assertEqual(outcome['state'], 'sent')
        self.assertEqual(authority.calls, [('post_sent', dict(channel='c1', error=''))])

    def test_sync_failure_records_post_failed(self):
        authority = RecordingAuthority()
        lane = SimpleNamespace(post_executor=PostExecutor(SyncTransport(URLError('refused')), channel='c1'),
                               post_rows=(), post_seconds=5.0, game_authority=authority)
        run_post(lane, dict(action='post', kind='summary'), post_state())
        self.assertEqual(authority.calls[0][0], 'post_failed')
        self.assertEqual(authority.calls[0][1]['error'], 'URLError')

    def test_dispatcher_path_records_the_worker_result(self):
        authority = RecordingAuthority()
        dispatcher = PostDispatcher(PostExecutor(SyncTransport(), channel='c1'), seconds=2.0)
        lane = SimpleNamespace(post_executor=dispatcher.executor, post_rows=(), post_seconds=5.0,
                               game_authority=authority, post_dispatcher=dispatcher)
        pending = run_post(lane, dict(action='post', kind='summary'), post_state())
        self.assertEqual(pending['state'], 'pending')
        self.assertEqual(authority.calls, [])
        deadline = time.monotonic() + 3
        while not authority.calls and time.monotonic() < deadline:
            time.sleep(0.02)
        dispatcher.close()
        self.assertEqual(authority.calls, [('post_sent', dict(channel='c1', error=''))])

    def test_a_broken_authority_does_not_break_the_turn(self):
        lane = SimpleNamespace(post_executor=PostExecutor(SyncTransport(), channel='c1'),
                               post_rows=(), post_seconds=5.0,
                               game_authority=RecordingAuthority(error=RuntimeError('boom')))
        outcome = run_post(lane, dict(action='post', kind='summary'), post_state())
        self.assertEqual(outcome['state'], 'sent')

    def test_no_authority_writes_nothing(self):
        lane = SimpleNamespace(post_executor=PostExecutor(SyncTransport(), channel='c1'),
                               post_rows=(), post_seconds=5.0)
        self.assertEqual(run_post(lane, dict(action='post', kind='summary'), post_state())['state'], 'sent')


class OwnerPreemptionTest(unittest.TestCase):
    """Supervised chat never bumps intent.version, so this stamp is the invalidator."""

    def test_owner_voice_after_the_call_started_preempts_it(self):
        lane = SimpleNamespace(last_owner_voice=105.0)
        self.assertTrue(SupervisedLane.owner_spoke_after(lane, 100.0))

    def test_owner_voice_before_the_call_does_not_preempt_it(self):
        lane = SimpleNamespace(last_owner_voice=95.0)
        self.assertFalse(SupervisedLane.owner_spoke_after(lane, 100.0))

    def test_no_owner_voice_ever_is_not_preemption(self):
        self.assertFalse(SupervisedLane.owner_spoke_after(SimpleNamespace(), 100.0))

    def test_callable_stamp_is_supported(self):
        lane = SimpleNamespace(last_owner_voice=lambda: 105.0)
        self.assertTrue(SupervisedLane.owner_spoke_after(lane, 100.0))


class WorldGuardTest(unittest.TestCase):
    """A post can outlive its world; the result must not drag the authority back."""

    def authority(self, world):
        a = CoreGameAuthority.__new__(CoreGameAuthority)   # no Core needed for this path
        a.lock = threading.Lock()
        a.events = deque(maxlen=8)
        a.world = world
        a.last_choice = None
        a.last_post = None
        return a

    def test_late_note_from_an_old_world_is_dropped(self):
        a = self.authority(('m2', 1, 1))
        self.assertFalse(a.note_if_world(('m1', 1, 1), 'post_sent', channel='c1', error=''))
        self.assertEqual(a.world, ('m2', 1, 1))
        self.assertEqual(list(a.events), [])
        self.assertIsNone(a.last_post)

    def test_the_current_world_still_records(self):
        a = self.authority(('m1', 1, 1))
        self.assertTrue(a.note_if_world(('m1', 1, 1), 'post_sent', channel='c1', error=''))
        self.assertEqual(a.last_post['kind'], 'post_sent')

    def test_dispatcher_result_after_a_world_change_is_dropped(self):
        authority = self.authority(('m1', 1, 1))
        dispatcher = PostDispatcher(PostExecutor(SyncTransport(), channel='c1'), seconds=2.0)
        lane = SimpleNamespace(post_executor=dispatcher.executor, post_rows=(), post_seconds=5.0,
                               game_authority=authority, post_dispatcher=dispatcher)
        state = dict(map='m1', bridgeSession=1, controlEpoch=1, pos=[1, 2, 3], serverTime=time.time())
        self.assertEqual(run_post(lane, dict(action='post', kind='summary'), state)['state'], 'pending')
        authority.world = ('m2', 1, 1)          # the world moves while the post is in flight
        deadline = time.monotonic() + 2
        while not dispatcher._queue.empty() and time.monotonic() < deadline:
            time.sleep(0.01)
        time.sleep(0.1)
        dispatcher.close()
        self.assertEqual(authority.world, ('m2', 1, 1))
        self.assertEqual([e for e in authority.events if str(e.get('kind', '')).startswith('post_')], [])
