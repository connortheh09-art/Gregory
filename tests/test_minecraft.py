from pathlib import Path
import sys
import unittest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from gregory_core.decision_contract import SchemaViolation
from gregory_core.minecraft import (ActionGate, IdleRefused, IntentView, MAX_SNAPSHOT,
                                    dispatch, snapshot)


class FakeExecutor:
    def __init__(self):
        self.started, self.cancelled = [], []

    def start(self, intent, token):
        self.started.append((token, intent))

    def cancel(self, token):
        self.cancelled.append(token)


def state(**over):
    base = dict(dimension='overworld', position=dict(x=12.44, y=64.0, z=-30.51),
                health=18, food=17, armor=4, xp_level=7, day=True,
                held=dict(name='iron_sword', count=1),
                inventory=[dict(name='bread', count=12), dict(name='oak_log', count=32),
                           dict(name='oak_log', count=8)],
                players=[dict(name='Connor', distance=4.2)],
                mobs=[dict(name='zombie', distance=14.3)])
    base.update(over)
    return base


class SnapshotTests(unittest.TestCase):
    def test_exact_numbers_and_shape(self):
        text = snapshot(state(action=dict(kind='follow', target='Connor', status='running', elapsed=12.4)))
        self.assertIn('where: overworld at (12.4, 64.0, -30.5), day', text)
        self.assertIn('self: health 18, food 17, armor 4, xp 7', text)
        self.assertIn('held: iron_sword x1', text)
        self.assertIn('bag: bread x12, oak_log x40', text)
        self.assertIn('near: Connor 4.2m', text)
        self.assertIn('mobs: zombie 14.3m', text)
        self.assertIn('doing: follow Connor, running, 12.4s', text)

    def test_absent_facts_are_stated_not_invented(self):
        text = snapshot(dict(position=dict(x=0, y=64, z=0)))
        self.assertIn('where: unknown at (0.0, 64.0, 0.0)', text)
        self.assertIn('self: no readings', text)
        self.assertNotIn('held:', text)
        self.assertNotIn('near:', text)

    def test_out_of_bounds_rejected(self):
        for bad in (state(health=21), state(food=-1), state(position=dict(x=float('nan'), y=0, z=0)),
                    state(position=dict(x=1e9, y=0, z=0)), state(inventory=[dict(name='', count=1)]),
                    state(players=[dict(name='a', distance=9999)])):
            with self.assertRaises(ValueError):
                snapshot(bad)

    def test_truncates_within_limit(self):
        crowd = [dict(name='p%d' % i, distance=float(i)) for i in range(60)]
        bag = [dict(name='stack%d' % i, count=64) for i in range(41)]
        text = snapshot(state(players=crowd, inventory=bag))
        self.assertLessEqual(len(text), MAX_SNAPSHOT)
        self.assertIn('(+54 more)', text)
        self.assertIn('(+33 more)', text)


class IntentViewTests(unittest.TestCase):
    def view(self):
        return IntentView(dict(players=[dict(name='Connor', distance=4.2)],
                               destinations=[dict(id='spawn', x=0.0, y=64.0, z=0.0),
                                             dict(id='home', x=10.0, y=64.0, z=-4.0)]))

    def test_decode_maps_labels_to_real_names_and_coords(self):
        view = self.view()
        follow = view.decode(dict(action='follow', player='P1'))
        self.assertEqual(follow['player'], 'Connor')
        goto = view.decode(dict(action='goto', destination='D2', budget_seconds=120))
        self.assertEqual(goto['target'], 'home')
        self.assertEqual(goto['position'], dict(x=10.0, y=64.0, z=-4.0))

    def test_decode_rejects_unknown_or_malformed(self):
        view = self.view()
        for bad in (dict(action='follow', player='P2'), dict(action='goto', destination='D9'),
                    dict(action='follow', player='Connor'), dict(action='stop', extra=1),
                    dict(action='goto', destination='D1', budget_seconds=5), dict()):
            with self.assertRaises(SchemaViolation):
                view.decode(bad)
        self.assertIsNone(view.decode(None))

    def test_schema_offers_only_what_the_world_allows(self):
        bare = IntentView(dict(players=[]))
        offered = [row['properties']['action']['enum'] for row in bare.schema()['properties']['intent']['anyOf']
                   if row['type'] == 'object']
        self.assertEqual(offered, [['look'], ['jump'], ['stop']])
        full = self.view().schema()
        actions = {row['properties']['action']['enum'][0] for row in full['properties']['intent']['anyOf']
                   if row['type'] == 'object'}
        self.assertEqual(actions, {'follow', 'look', 'goto', 'jump', 'stop'})


class GateTests(unittest.TestCase):
    def test_idle_never_preempts_an_owner_request(self):
        gate = ActionGate()
        token = gate.owner_request(dict(action='follow', player='Connor'))
        with self.assertRaises(IdleRefused):
            gate.idle_request(dict(action='jump'))
        self.assertEqual(gate.active['id'], token)

    def test_stop_mid_path_discards_a_late_result(self):
        gate, executor = ActionGate(), FakeExecutor()
        token = dispatch(gate, executor, dict(action='goto', target='home'))
        self.assertEqual(executor.started[0][0], token)
        dispatch(gate, executor, dict(action='stop'))
        self.assertEqual(executor.cancelled, [token])
        self.assertEqual(gate.status, 'stopped')
        self.assertFalse(gate.report(token, dict(status='arrived', evidence={'distance': 0})))
        self.assertEqual(gate.discarded, 1)
        self.assertFalse(gate.verified)
        self.assertFalse(gate.may_say("I'm there."))

    def test_done_claim_requires_verified_outcome(self):
        gate = ActionGate()
        token = gate.owner_request(dict(action='goto', target='home'))
        self.assertFalse(gate.may_say('Made it, standing by the door.'))
        self.assertTrue(gate.may_say('On my way over.'))
        self.assertTrue(gate.report(token, dict(status='arrived', evidence={'distance': 0.4})))
        self.assertTrue(gate.may_say('Made it, standing by the door.'))

    def test_failure_blocks_the_claim(self):
        gate = ActionGate()
        token = gate.owner_request(dict(action='jump'))
        self.assertFalse(gate.report(token, dict(status='timed_out')))
        self.assertEqual(gate.status, 'timed_out')
        self.assertFalse(gate.may_say('All set.'))

    def test_superseded_token_cannot_report(self):
        gate = ActionGate()
        first = gate.owner_request(dict(action='follow', player='Connor'))
        second = gate.owner_request(dict(action='goto', target='home'))
        self.assertFalse(gate.report(first, dict(status='arrived')))
        self.assertEqual(gate.discarded, 1)
        self.assertTrue(gate.report(second, dict(status='arrived')))

    def test_stop_with_nothing_running_is_a_no_op(self):
        gate, executor = ActionGate(), FakeExecutor()
        self.assertIsNone(dispatch(gate, executor, dict(action='stop')))
        self.assertEqual(executor.cancelled, [None])


if __name__ == '__main__':
    unittest.main()
