"""Exercise the recipe tool through the actual Core without a provider or game connection."""
from concurrent.futures import ThreadPoolExecutor
import json
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Event
import unittest

from gregory_core.decision_contract import SchemaViolation
from gregory_core.minecraft import ActionGate, decide
from gregory_core.minecraft_chat import play
from gregory_core.minecraft_http import ExecutorRefused, HttpExecutor
from gregory_core.runtime import Core, FixtureProvider


STATE = {'position': {'x': 0, 'y': 64, 'z': 0}}
LOOKUP = {'action': 'check_recipe', 'item': 'bucket', 'count': 1}
FACTS = {'item': 'bucket', 'count': 1, 'status': 'crafting_options', 'options': [
    {'station': 'crafting_table', 'batches': 1, 'produces': 1,
     'ingredients': [{'name': 'iron_ingot', 'need': 3, 'have': 1, 'missing': 2}]},
]}


class Provider(FixtureProvider):
    def __init__(self, *intents):
        self.intents = iter(intents)
        self.requests = []

    def generate_constrained(self, profile, prompt, *, images, response_schema,
                             purpose, surface, world, world_name):
        self.requests.append((prompt, dict(world_name=world_name, response_schema=response_schema)))
        return dict(intent=next(self.intents), say='Fixture reply.', used_memory_ids=[])


class RecipeTurnTests(unittest.TestCase):
    def run_turn(self, provider, **kwargs):
        with TemporaryDirectory() as root:
            core = Core(Path(root) / 'core', provider=provider).start()
            try:
                return decide(core, 'Can you make me a bucket?', STATE, **kwargs)
            finally:
                core.call('stop')
                core.thread.join(3)

    def test_core_requests_recipe_then_sees_exact_facts_in_speech_only_turn(self):
        provider = Provider(LOOKUP, None)
        calls = []

        def lookup(item, count):
            calls.append((item, count))
            return FACTS

        result = self.run_turn(provider, recipe_lookup=lookup)
        self.assertEqual(calls, [('bucket', 1)])
        self.assertIsNone(result['intent'])
        first, second = provider.requests
        self.assertEqual(first[1]['world_name'], 'minecraft')
        self.assertIn('check_recipe', json.dumps(first[1]['response_schema']))
        self.assertIn(json.dumps(FACTS), second[0])
        self.assertEqual(second[1]['response_schema']['properties']['intent'],
                         {'anyOf': [{'type': 'null'}]})

    def test_owner_turn_dispatches_once_and_waits_for_the_body_receipt(self):
        calls = []

        def body(method, path, payload):
            calls.append((method, path, payload))
            reply = dict(ok=True, boot='body')
            if path == '/state':
                reply['state'] = STATE
            elif path.startswith('/outcomes') and len(calls) == 4:
                reply['events'] = [dict(id=1, token='core:1', status='jumped')]
            return 200, reply

        executor = HttpExecutor('http://localhost', 'test-credential-123', transport=body)
        gate = ActionGate(epoch='core')
        with TemporaryDirectory() as root:
            core = Core(Path(root) / 'core', provider=Provider({'action': 'jump'})).start()
            try:
                result = executor.owner_turn(core, gate, 'Jump once.')
                self.assertEqual(result, dict(say='', token='core:1'))
                self.assertFalse(gate.verified)
                self.assertEqual(calls[2], ('POST', '/act', {
                    'token': 'core:1', 'intent': {'action': 'jump'}, 'boot': 'body',
                }))
                self.assertEqual(executor.pump(gate), [('core:1', True)])
                self.assertTrue(gate.verified)
            finally:
                core.call('stop')
                core.thread.join(3)

    def test_public_skills_round_trip_against_fresh_inventory_and_receipts(self):
        actions = [
            {'action': 'collect_block', 'block': 'oak_log'},
            {'action': 'craft', 'item': 'oak_planks', 'count': 4},
            {'action': 'craft', 'item': 'crafting_table', 'count': 1},
        ]
        events, sent = [], []
        inventory = []

        def body(method, path, payload):
            reply = dict(ok=True, boot='body')
            if path == '/state':
                reply.update(state=dict(STATE, inventory=inventory.copy()), skills=['collect_block', 'craft'])
            elif path.startswith('/outcomes'):
                since = int(path.rsplit('=', 1)[1])
                reply['events'] = [event for event in events if event['id'] > since]
            elif path == '/act':
                wire = payload['intent']
                sent.append(wire)
                args = wire['args']
                item = args.get('item', args.get('block'))
                count = args.get('count', 1)
                inventory[:] = [dict(name=item, count=count)]
                events.append(dict(id=len(sent), token=payload['token'], skill=wire['skill'],
                                   status='arrived', evidence=dict(verified=len(sent) < 3)))
            return 200, reply

        provider = Provider(*actions)
        executor = HttpExecutor('http://localhost', 'test-credential-123', transport=body)
        gate = ActionGate(epoch='core')
        with TemporaryDirectory() as root:
            core = Core(Path(root) / 'core', provider=provider).start()
            try:
                for verified in (True, True, False):
                    result = executor.owner_turn(core, gate, 'Make a crafting table.')
                    self.assertEqual(result['say'], '')
                    self.assertFalse(gate.verified)
                    self.assertEqual(executor.pump(gate), [(result['token'], verified)])
                self.assertEqual([wire['skill'] for wire in sent], ['collect_block', 'craft', 'craft'])
                self.assertIn('oak_log', provider.requests[1][0])
                self.assertIn('oak_planks', provider.requests[2][0])
                self.assertEqual(gate.status, 'failed')
            finally:
                core.call('stop')
                core.thread.join(3)

    def test_stop_invalidates_a_model_reply_before_it_can_dispatch(self):
        thinking, release = Event(), Event()
        calls = []

        class HeldProvider(Provider):
            def generate_constrained(self, profile, prompt, *, images, response_schema,
                                     purpose, surface, world, world_name):
                thinking.set()
                if not release.wait(3):
                    raise TimeoutError('test did not release model')
                return super().generate_constrained(
                    profile, prompt, images=images, response_schema=response_schema,
                    purpose=purpose, surface=surface, world=world, world_name=world_name)

        def body(method, path, payload):
            calls.append(path)
            return 200, dict(ok=True, boot='body', state=STATE)

        executor = HttpExecutor('http://localhost', 'test-credential-123', transport=body)
        gate = ActionGate(epoch='core')
        with TemporaryDirectory() as root, ThreadPoolExecutor(max_workers=1) as worker:
            core = Core(Path(root) / 'core', provider=HeldProvider({'action': 'jump'})).start()
            try:
                turn = worker.submit(executor.owner_turn, core, gate, 'Jump once.')
                self.assertTrue(thinking.wait(2))
                self.assertIsNone(executor.stop(gate))
                release.set()
                with self.assertRaisesRegex(ExecutorRefused, 'invalidated by stop'):
                    turn.result(timeout=2)
                self.assertNotIn('/act', calls)
                self.assertIsNone(gate.current())
            finally:
                release.set()
                core.call('stop')
                core.thread.join(3)

    def test_failed_lookup_is_unavailable_not_an_empty_recipe(self):
        provider = Provider(LOOKUP, None)

        def unavailable(*_):
            raise TimeoutError()

        self.run_turn(provider, recipe_lookup=unavailable)
        self.assertIn('"status": "unavailable"', provider.requests[1][0])

    def test_lookup_is_not_offered_without_game_reader(self):
        provider = Provider(LOOKUP)
        with self.assertRaises(SchemaViolation):
            self.run_turn(provider)
        self.assertEqual(len(provider.requests), 1)

    def test_lookup_cannot_dispatch_an_action(self):
        provider = Provider(LOOKUP, {'action': 'jump'})
        with self.assertRaises(SchemaViolation):
            self.run_turn(provider, recipe_lookup=lambda *_: FACTS)


class ChatPilotTests(unittest.TestCase):
    def test_unsupported_and_missing_materials_never_dispatch(self):
        craft = dict(action='craft', item='crafting_table', count=1)
        for question, logs, intent, expected in (
                ('place the crafting table', 2, dict(action='unsupported'), "I can't do that yet."),
                ('place the crafting table', 2, craft, "I can't do that yet."),
                ('smelt iron', 2, dict(action='unsupported'), "I can't do that yet."),
                ('make a crafting table', 0, craft, 'I need 1 oak log first.'),
                ('hello', 2, None, '')):
            with self.subTest(question=question, intent=intent), TemporaryDirectory() as root:
                turn = dict(id=1, text=question)

                def body(method, path, payload):
                    if path == '/state':
                        inventory = [dict(name='oak_log', count=logs)] if logs else []
                        return 200, dict(ok=True, boot='body', chatTurn=turn,
                                         state=dict(STATE, inventory=inventory), skills=['craft'])
                    self.assertTrue(path.startswith('/outcomes'), 'unexpected body call: ' + path)
                    return 200, dict(ok=True, boot='body', events=[])

                core = Core(Path(root) / 'core', provider=Provider(intent)).start()
                try:
                    executor = HttpExecutor('http://localhost', 'test-credential-123', transport=body)
                    self.assertEqual(play(core, executor, ActionGate(), turn), expected)
                finally:
                    core.call('stop')
                    core.thread.join(3)

    def test_table_reply_waits_for_both_server_receipts_and_never_retries(self):
        turn = dict(id=1, text='Make a crafting table')
        for log_count, plank_status, expected in [
                (1, 'arrived', ['oak_planks', 'crafting_table']),
                (2, 'arrived', ['oak_planks', 'crafting_table']),
                (1, 'unverified', ['oak_planks'])]:
            with self.subTest(log_count=log_count, plank_status=plank_status), TemporaryDirectory() as root:
                items = []
                events = []

                def body(method, path, payload):
                    result = dict(ok=True, boot='body')
                    if path == '/state':
                        result.update(state=dict(STATE, inventory=[dict(name='oak_log', count=log_count)]),
                                      skills=['craft'], chatTurn=turn)
                    elif path == '/act':
                        self.assertEqual(payload['chatTurn'], 1)
                        item = payload['intent']['args']['item']
                        items.append(item)
                        status = plank_status if item == 'oak_planks' else 'arrived'
                        events.append(dict(id=len(items), token=payload['token'], skill='craft',
                                           status=status, evidence=dict(verified=status == 'arrived')))
                    elif path.startswith('/outcomes'):
                        since = int(path.split('=')[-1])
                        result['events'] = [event for event in events if event['id'] > since]
                    return 200, result

                provider = Provider(dict(action='craft', item='crafting_table', count=1))
                core = Core(Path(root) / 'core', provider=provider).start()
                try:
                    executor = HttpExecutor('http://localhost', 'test-credential-123', transport=body)
                    reply = play(core, executor, ActionGate(), turn)
                finally:
                    core.call('stop')
                    core.thread.join(3)
                self.assertEqual(items, expected)
                self.assertEqual(reply.startswith('Crafted'), plank_status == 'arrived')
