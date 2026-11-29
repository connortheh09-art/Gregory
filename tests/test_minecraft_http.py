import unittest

from gregory_core.minecraft import ActionGate, dispatch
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
    def test_start_learns_the_boot_then_posts_the_translated_intent(self):
        client, transport = executor([(200, {'ok': True, 'boot': 'b1', 'state': {}}),
                                      (202, {'ok': True, 'token': 'x:5'})])
        client.start({'action': 'jump'}, 'x:5')
        methods = [(call[0], call[1]) for call in transport.calls]
        self.assertEqual(methods, [('GET', '/state'), ('POST', '/act')])
        self.assertEqual(transport.calls[1][2], {'token': 'x:5', 'intent': {'action': 'jump'}, 'boot': 'b1'})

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
        gate = ActionGate(clock=lambda: 0.0, epoch='b1')
        token = gate.owner_request({'action': 'jump'})
        client, _ = executor([(200, {'ok': True, 'events': [
            {'id': 1, 'token': token, 'status': 'arrived', 'evidence': {'distance': 0.4}}]})])
        reported = client.pump(gate)
        self.assertEqual(reported, [(token, True)])
        self.assertTrue(gate.verified)
        self.assertEqual(gate.status, 'done')
        self.assertEqual(gate.last['evidence'], {'distance': 0.4})

    def test_a_stale_token_is_discarded(self):
        gate = ActionGate(clock=lambda: 0.0, epoch='b1')
        stale = gate.owner_request({'action': 'jump'})
        gate.owner_request({'action': 'jump'})
        client, _ = executor([(200, {'ok': True, 'events': [
            {'id': 2, 'token': stale, 'status': 'arrived', 'evidence': {}}]})])
        self.assertEqual(client.pump(gate), [(stale, False)])
        self.assertFalse(gate.verified)
        self.assertEqual(gate.discarded, 1)

    def test_an_unknown_status_is_dropped_and_costs_nothing(self):
        gate = ActionGate(clock=lambda: 0.0, epoch='b1')
        token = gate.owner_request({'action': 'jump'})
        client, _ = executor([(200, {'ok': True, 'events': [
            {'id': 3, 'token': token, 'status': 'vibed', 'evidence': {}}]})])
        self.assertEqual(client.pump(gate), [])
        self.assertFalse(gate.verified)
        self.assertIsNotNone(gate.active)

    def test_an_outcome_from_another_core_run_is_dropped(self):
        gate = ActionGate(clock=lambda: 0.0, epoch='b2')
        token = gate.owner_request({'action': 'jump'})
        client, _ = executor([(200, {'ok': True, 'events': [
            {'id': 4, 'token': 'b1:1', 'status': 'arrived', 'evidence': {}},
            {'id': 5, 'token': token, 'status': 'jumped', 'evidence': {}}]})])
        reported = client.pump(gate)
        self.assertEqual(reported, [(token, True)])
        self.assertEqual(gate.status, 'done')

    def test_since_advances_so_events_are_not_replayed(self):
        client, transport = executor([
            (200, {'ok': True, 'events': [{'id': 4, 'token': 'x:1', 'status': 'failed', 'evidence': {}}]}),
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

    def test_an_epoch_is_generated_even_when_the_caller_forgets(self):
        first, second = ActionGate(clock=lambda: 0.0), ActionGate(clock=lambda: 0.0)
        one = first.owner_request({'action': 'jump'})
        two = second.owner_request({'action': 'jump'})
        # Plain int tokens are gone: a forgotten epoch can no longer reintroduce the
        # restart collision, and two runs never share a token.
        self.assertIsInstance(one, str)
        self.assertIn(':', one)
        self.assertNotEqual(one, two)
        self.assertTrue(one.endswith(':1') and two.endswith(':1'))

    def test_a_restart_cannot_accept_the_previous_run_token(self):
        old = ActionGate(clock=lambda: 0.0, epoch='bootA')
        old.owner_request({'action': 'jump'})
        new = ActionGate(clock=lambda: 0.0, epoch='bootB')
        new.owner_request({'action': 'jump'})
        self.assertFalse(new.report('bootA:1', {'status': 'arrived', 'evidence': {}}))
        self.assertEqual(new.discarded, 1)
        self.assertTrue(new.report('bootB:1', {'status': 'arrived', 'evidence': {}}))


class BootTest(unittest.TestCase):
    def test_a_first_reply_is_a_handshake_not_a_restart(self):
        client, _ = executor([(200, {'ok': True, 'boot': 'b1', 'state': {}})])
        client.state()
        self.assertEqual(client.boot, 'b1')
        self.assertEqual(client.last_event, 0)
        self.assertFalse(client.restarted)

    def test_the_first_action_of_a_session_is_not_declared_dead(self):
        gate = ActionGate(clock=lambda: 0.0, epoch='c1')
        client, _ = executor([
            (200, {'ok': True, 'boot': 'b1', 'state': {}}),
            (202, {'ok': True, 'boot': 'b1', 'token': 'c1:1'}),
            (200, {'ok': True, 'boot': 'b1', 'events': []}),
        ])
        token = gate.owner_request({'action': 'follow'})
        client.start({'action': 'follow', 'player': 'kailey_hoch'}, token)
        self.assertEqual(client.pump(gate), [])
        self.assertEqual(gate.status, 'running')
        self.assertIsNotNone(gate.active)

    def test_restart_discovered_by_poll_retries_without_the_old_cursor(self):
        client, transport = executor([
            (200, {'ok': True, 'boot': 'old', 'events': [{'id': 40}]}),
            (200, {'ok': True, 'boot': 'new', 'events': []}),
            (200, {'ok': True, 'boot': 'new', 'events': [{'id': 1}]}),
        ])
        client.outcomes()
        self.assertEqual(client.outcomes(), [{'id': 1}])
        self.assertEqual(transport.calls[-1][1], '/outcomes?since=0')
        self.assertEqual(client.last_event, 1)

    def test_a_body_restart_resets_the_mark(self):
        client, transport = executor([
            (200, {'ok': True, 'boot': 'b1', 'state': {}}),
            (200, {'ok': True, 'boot': 'b2', 'state': {}}),
        ])
        client.state()
        client.last_event = 40
        client.state()
        self.assertEqual(client.boot, 'b2')
        self.assertEqual(client.last_event, 0)

    def test_an_outcome_recorded_before_the_new_boot_is_seen_is_not_swallowed(self):
        gate = ActionGate(clock=lambda: 0.0, epoch='c1')
        token = gate.owner_request({'action': 'jump'})
        client, _ = executor([(200, {'ok': True, 'boot': 'newbody', 'events': [
            {'id': 1, 'token': token, 'status': 'jumped', 'evidence': {}}]})])
        reported = client.pump(gate)
        # The action finished before we noticed the restart: its outcome wins.
        self.assertEqual(reported, [(token, True)])
        self.assertTrue(gate.verified)

    def test_a_restart_that_killed_the_action_reports_it_failed(self):
        gate = ActionGate(clock=lambda: 0.0, epoch='c1')
        client, transport = executor([
            (200, {'ok': True, 'boot': 'b1', 'state': {}}),
            (202, {'ok': True, 'boot': 'b1', 'token': 'c1:1'}),
            (200, {'ok': True, 'boot': 'b2', 'state': {}}),
            (200, {'ok': True, 'boot': 'b2', 'events': []}),
        ])
        token = gate.owner_request({'action': 'jump'})
        client.start({'action': 'jump'}, token)
        client.state()  # the body came back with a different boot id
        self.assertEqual(client.pump(gate), [(token, False)])
        self.assertEqual(gate.status, 'failed')
        self.assertEqual(gate.last['evidence']['reason'], 'executor_restarted')
        self.assertFalse(gate.verified)

    def test_a_refused_start_leaves_no_active_token(self):
        gate = ActionGate(clock=lambda: 0.0, epoch='c1')
        client, _ = executor([
            (200, {'ok': True, 'boot': 'b1', 'state': {}}),
            (400, {'ok': False, 'error': 'intent required'}),
        ])
        with self.assertRaises(ExecutorRefused):
            dispatch(gate, client, {'action': 'jump'})
        self.assertIsNone(gate.current())
        self.assertEqual(gate.status, 'failed')
        self.assertEqual(gate.last['evidence']['reason'], 'start_refused')


class GateIntegrationTest(unittest.TestCase):
    def test_stop_is_believed_only_when_the_body_confirms(self):
        gate = ActionGate(clock=lambda: 0.0, epoch='b1')
        token = gate.owner_request({'action': 'goto'})
        client, _ = executor([(200, {'ok': True, 'outcome': {'token': token, 'status': 'cancelled'}})])
        gate.stop(client)
        self.assertEqual(gate.status, 'stopped')

    def test_an_unconfirmed_stop_is_reported_as_unconfirmed(self):
        gate = ActionGate(clock=lambda: 0.0, epoch='b1')
        gate.owner_request({'action': 'goto'})
        client, _ = executor([(200, {'ok': True, 'outcome': {'token': 'other:1', 'status': 'cancelled'}})])
        gate.stop(client)
        self.assertEqual(gate.status, 'stop_unconfirmed')
        self.assertFalse(gate.verified)

    def test_a_done_claim_is_blocked_until_verified(self):
        gate = ActionGate(clock=lambda: 0.0, epoch='b1')
        token = gate.owner_request({'action': 'goto'})
        self.assertFalse(gate.may_say("I'm there"))
        gate.report(token, {'status': 'arrived', 'evidence': {}})
        self.assertTrue(gate.may_say("I'm there"))


if __name__ == '__main__':
    unittest.main()
