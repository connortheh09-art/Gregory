import unittest

from gregory_core.minecraft import ActionGate
from gregory_core.minecraft_http import ExecutorRefused, HttpExecutor, to_body

TOKEN = 'test-token-0123456789'


class FakeTransport:
    """Records calls and replays canned replies. No sockets, no Node."""

    def __init__(self, replies=None):
        self.replies = list(replies or [])
        self.calls = []

    def __call__(self, method, path, payload):
        self.calls.append((method, path, payload))
        if not self.replies:
            return 200, {'ok': True}
        return self.replies.pop(0)


def executor(replies=None):
    transport = FakeTransport(replies)
    return HttpExecutor('http://127.0.0.1:8787', TOKEN, transport=transport), transport


class TranslationTest(unittest.TestCase):
    def test_goto_carries_numbers_not_names(self):
        body = to_body({'action': 'goto', 'position': {'x': 1, 'y': 64, 'z': -3}, 'within': 1}, 7)
        self.assertEqual(body['token'], 7)
        self.assertEqual(body['intent'], {'action': 'goto', 'position': {'x': 1.0, 'y': 64.0, 'z': -3.0}, 'within': 1})

    def test_a_named_target_is_refused(self):
        with self.assertRaises(ExecutorRefused):
            to_body({'action': 'goto', 'target': 'the village'}, 1)

    def test_follow_needs_a_player(self):
        self.assertEqual(to_body({'action': 'follow', 'player': 'Connor'}, 2)['intent'],
                         {'action': 'follow', 'entity': 'Connor'})
        with self.assertRaises(ExecutorRefused):
            to_body({'action': 'follow'}, 3)

    def test_unknown_actions_are_refused(self):
        with self.assertRaises(ExecutorRefused):
            to_body({'action': 'fly'}, 4)


class ExecutorTest(unittest.TestCase):
    def test_start_posts_the_translated_intent(self):
        client, transport = executor([(202, {'ok': True, 'token': 5})])
        client.start({'action': 'jump'}, 5)
        method, path, payload = transport.calls[0]
        self.assertEqual((method, path), ('POST', '/act'))
        self.assertEqual(payload, {'token': 5, 'intent': {'action': 'jump'}})

    def test_a_refusal_is_an_error_not_a_silent_success(self):
        client, _ = executor([(400, {'ok': False, 'error': 'intent required'})])
        with self.assertRaises(ExecutorRefused):
            client.start({'action': 'jump'}, 5)

    def test_unauthorised_is_named(self):
        client, _ = executor([(401, {'ok': False, 'error': 'unauthorised'})])
        with self.assertRaises(ExecutorRefused):
            client.state()

    def test_cancel_is_confirmed_only_for_this_token(self):
        client, _ = executor([(200, {'ok': True, 'outcome': {'token': 5, 'status': 'cancelled'}})])
        self.assertTrue(client.cancel(5))
        client, _ = executor([(200, {'ok': True, 'outcome': {'token': 4, 'status': 'cancelled'}})])
        self.assertFalse(client.cancel(5))
        client, _ = executor([(200, {'ok': True, 'outcome': {'token': 5, 'status': 'failed'}})])
        self.assertFalse(client.cancel(5))


class PumpTest(unittest.TestCase):
    def test_a_verified_outcome_completes_the_gate(self):
        client, _ = executor([(200, {'ok': True, 'events': [
            {'id': 1, 'token': 9, 'status': 'arrived', 'evidence': {'distance': 0.4}}]})])
        gate = ActionGate(clock=lambda: 0.0)
        gate.owner_request({'action': 'jump'})
        gate.active['id'] = 9
        reported = client.pump(gate)
        self.assertEqual(reported, [(9, True)])
        self.assertTrue(gate.verified)
        self.assertEqual(gate.status, 'done')
        self.assertEqual(gate.last['evidence'], {'distance': 0.4})

    def test_a_stale_token_is_discarded(self):
        client, _ = executor([(200, {'ok': True, 'events': [
            {'id': 2, 'token': 1, 'status': 'arrived', 'evidence': {}}]})])
        gate = ActionGate(clock=lambda: 0.0)
        gate.owner_request({'action': 'jump'})
        gate.active['id'] = 99  # a newer request owns the gate now
        self.assertEqual(client.pump(gate), [(1, False)])
        self.assertFalse(gate.verified)
        self.assertEqual(gate.discarded, 1)

    def test_an_unknown_status_is_dropped_and_costs_nothing(self):
        client, _ = executor([(200, {'ok': True, 'events': [
            {'id': 3, 'token': 9, 'status': 'vibed', 'evidence': {}}]})])
        gate = ActionGate(clock=lambda: 0.0)
        gate.owner_request({'action': 'jump'})
        gate.active['id'] = 9
        self.assertEqual(client.pump(gate), [])
        self.assertFalse(gate.verified)
        self.assertIsNotNone(gate.active)

    def test_since_advances_so_events_are_not_replayed(self):
        client, transport = executor([
            (200, {'ok': True, 'events': [{'id': 4, 'token': 9, 'status': 'failed', 'evidence': {}}]}),
            (200, {'ok': True, 'events': []}),
        ])
        client.outcomes()
        client.outcomes()
        self.assertEqual(transport.calls[0][1], '/outcomes?since=0')
        self.assertEqual(transport.calls[1][1], '/outcomes?since=4')


class EpochTest(unittest.TestCase):
    def test_tokens_carry_the_core_boot_epoch(self):
        gate = ActionGate(clock=lambda: 0.0, epoch='bootA')
        self.assertEqual(gate.owner_request({'action': 'jump'}), 'bootA:1')
        self.assertEqual(gate.current(), 'bootA:1')

    def test_a_restart_cannot_accept_the_previous_run_token(self):
        old = ActionGate(clock=lambda: 0.0, epoch='bootA')
        old.owner_request({'action': 'jump'})
        new = ActionGate(clock=lambda: 0.0, epoch='bootB')
        new.owner_request({'action': 'jump'})
        self.assertFalse(new.report('bootA:1', {'status': 'arrived', 'evidence': {}}))
        self.assertEqual(new.discarded, 1)
        self.assertTrue(new.report('bootB:1', {'status': 'arrived', 'evidence': {}}))


class BootTest(unittest.TestCase):
    def test_the_first_reply_skips_the_existing_backlog(self):
        client, transport = executor([
            (200, {'ok': True, 'boot': 'b1', 'state': {}}),
            (200, {'ok': True, 'boot': 'b1', 'events': [{'id': 5}, {'id': 9}]}),
            (200, {'ok': True, 'boot': 'b1', 'events': []}),
        ])
        client.state()
        self.assertEqual(client.boot, 'b1')
        self.assertEqual(client.last_event, 9)
        client.outcomes()
        self.assertEqual([c[1] for c in transport.calls], ['/state', '/outcomes?since=0', '/outcomes?since=9'])

    def test_a_body_restart_resets_the_high_water_mark(self):
        client, transport = executor([
            (200, {'ok': True, 'boot': 'b1', 'state': {}}),
            (200, {'ok': True, 'boot': 'b1', 'events': [{'id': 40}]}),
            (200, {'ok': True, 'boot': 'b2', 'state': {}}),
            (200, {'ok': True, 'boot': 'b2', 'events': [{'id': 1}]}),
            (200, {'ok': True, 'boot': 'b2', 'events': [{'id': 2}]}),
        ])
        client.state()
        self.assertEqual(client.last_event, 40)
        client.state()
        self.assertEqual(client.boot, 'b2')
        self.assertEqual(client.last_event, 1)
        client.outcomes()
        self.assertEqual(transport.calls[-1][1], '/outcomes?since=1')


class GateIntegrationTest(unittest.TestCase):
    def test_stop_is_believed_only_when_the_body_confirms(self):
        client, _ = executor([(200, {'ok': True, 'outcome': {'token': 3, 'status': 'cancelled'}})])
        gate = ActionGate(clock=lambda: 0.0)
        gate.owner_request({'action': 'goto'})
        gate.active['id'] = 3
        gate.stop(client)
        self.assertEqual(gate.status, 'stopped')

    def test_an_unconfirmed_stop_is_reported_as_unconfirmed(self):
        client, _ = executor([(200, {'ok': True, 'outcome': {'token': 8, 'status': 'failed'}})])
        gate = ActionGate(clock=lambda: 0.0)
        gate.owner_request({'action': 'goto'})
        gate.active['id'] = 3
        gate.stop(client)
        self.assertEqual(gate.status, 'stop_unconfirmed')
        self.assertFalse(gate.verified)

    def test_a_done_claim_is_blocked_until_verified(self):
        gate = ActionGate(clock=lambda: 0.0)
        gate.owner_request({'action': 'goto'})
        self.assertFalse(gate.may_say("I'm there"))
        gate.report(1, {'status': 'arrived', 'evidence': {}})
        self.assertTrue(gate.may_say("I'm there"))


if __name__ == '__main__':
    unittest.main()
