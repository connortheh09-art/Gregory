"""Minecraft adapter: exact state in, bounded intents out, verified outcomes only.

No network, no database, no dispatcher. The bot (mineflayer) is a transport seam; this
module owns what Gregory is told about the world, what he may ask for, and whether he is
allowed to claim that it worked. Pathfinding and movement live in the executor, not here,
so the model picks intents and the code does the moving.
"""
import json
import math
import re
from copy import deepcopy
from http.client import HTTPConnection, HTTPException
from urllib.parse import urlencode

from gregory_core.decision_contract import SchemaViolation, validate, obj, text, enum, envelope

MAX_SNAPSHOT = 1400
MAX_INVENTORY_ROWS = 8
MAX_PLAYERS = 6
MAX_HOSTILES = 4
PUBLIC_SKILLS = ('collect_block', 'craft')
ACTIONS = ('follow', 'goto', 'stop', 'jump', 'look') + PUBLIC_SKILLS
VERIFIED = ('arrived', 'jumped', 'looked')
FAILED = ('failed', 'timed_out', 'interrupted', 'cancelled', 'no_model')
DONE_PHRASES = ("i'm there", 'im there', 'i am there', 'made it', 'arrived',
                'i finished', 'finished that', 'done with that', 'all set', 'completed that')
STOP_PHRASES = ('i stopped', 'i have stopped', "i'm stopped", 'halted', 'standing still', 'holding still')
_SPAN = 30_000_000


class IdleRefused(ValueError):
    """Idle activity may not start while an owner request is in flight."""


class StopUnconfirmed(ValueError):
    """The executor could not confirm that movement actually stopped."""


def _num(value, lo, hi, name):
    if type(value) not in (int, float) or not math.isfinite(value) or not lo <= value <= hi:
        raise ValueError('bounded %s required' % name)
    return value


def _word(value, limit, name):
    if not isinstance(value, str) or not value or len(value) > limit:
        raise ValueError('bounded %s required' % name)
    return value


def _position(pos):
    if not isinstance(pos, dict):
        raise ValueError('bounded position required')
    return tuple(round(_num(pos.get(axis), -_SPAN, _SPAN, 'position'), 1) for axis in 'xyz')


def _rows(value, name, limit):
    if value is None:
        return []
    if type(value) is not list or len(value) > limit:
        raise ValueError('bounded %s required' % name)
    return value


def _line_items(rows, suffix='', cap=None):
    """'bread x12, oak_log x32' from [{name,count}] — order kept, never guessed."""
    if not rows:
        return 'empty'
    out, seen = [], {}
    for row in rows:
        if not isinstance(row, dict):
            raise ValueError('bounded item required')
        name = _word(row.get('name'), 64, 'item name')
        count = _num(row.get('count', 1), 1, 6400, 'item count')
        seen[name] = seen.get(name, 0) + count
    for name, count in seen.items():
        out.append('%s x%g' % (name, count))
    if cap is not None and len(out) > cap:
        return ', '.join(out[:cap]) + ' (+%d more)%s' % (len(out) - cap, suffix)
    return ', '.join(out) + suffix


def _near(rows, cap, unit='m'):
    if not rows:
        return 'nobody'
    pairs = []
    for row in rows:
        if not isinstance(row, dict):
            raise ValueError('bounded entity required')
        name = _word(row.get('name'), 64, 'entity name')
        dist = _num(row.get('distance'), 0, 512, 'entity distance')
        pairs.append((dist, name))
    pairs.sort()
    shown = ['%s %.1f%s' % (name, dist, unit) for dist, name in pairs[:cap]]
    if len(pairs) > cap:
        shown.append('(+%d more)' % (len(pairs) - cap))
    return ', '.join(shown)


def snapshot(state, *, limit=MAX_SNAPSHOT):
    """Exact, bounded text block for one turn. Every number comes from the server.

    Fields, all optional except position: dimension, health, food, armor, xp_level,
    held, inventory, players, mobs, action, day. Absent facts are stated as absent,
    never filled in.
    """
    if type(state) is not dict:
        raise ValueError('bounded state required')
    if type(limit) is not int or not 200 <= limit <= 4000:
        raise ValueError('bounded limit required')
    pos = _position(state.get('position'))
    dimension = _word(state.get('dimension') or 'unknown', 40, 'dimension')
    day = state.get('day')
    when = '' if day not in (True, False) else (', day' if day else ', night')
    lines = ['where: %s at (%.1f, %.1f, %.1f)%s' % (dimension, pos[0], pos[1], pos[2], when)]
    stats = []
    for key, name, hi in (('health', 'health', 20), ('food', 'food', 20), ('armor', 'armor', 20), ('xp_level', 'xp', 100000)):
        if key in state:
            stats.append('%s %g' % (name, _num(state[key], 0, hi, name)))
    lines.append('self: ' + (', '.join(stats) if stats else 'no readings'))
    held = state.get('held')
    if held is not None:
        lines.append('held: ' + _line_items([held] if isinstance(held, dict) else held))
    if 'inventory' in state:
        lines.append('bag: ' + _line_items(_rows(state['inventory'], 'inventory', 41), cap=MAX_INVENTORY_ROWS))
    if 'players' in state:
        lines.append('near: ' + _near(_rows(state['players'], 'players', 64), MAX_PLAYERS))
    if 'mobs' in state:
        lines.append('mobs: ' + _near(_rows(state['mobs'], 'mobs', 64), MAX_HOSTILES))
    action = state.get('action')
    if action:
        if not isinstance(action, dict):
            raise ValueError('bounded action required')
        kind = _word(action.get('kind'), 20, 'action kind')
        status = _word(action.get('status', 'running'), 20, 'action status')
        target = action.get('target')
        elapsed = action.get('elapsed')
        bits = '%s %s, %s' % (kind, target if isinstance(target, str) else '', status)
        if elapsed is not None:
            bits += ', %gs' % _num(elapsed, 0, 36000, 'elapsed')
        lines.append('doing: ' + ' '.join(bits.split()))
    out = '\n'.join(lines)
    while len(out) > limit and len(lines) > 2:
        lines.pop()
        lines[-1] = lines[-1] + ' (truncated)'
        out = '\n'.join(lines)
    if len(out) > limit:
        raise ValueError('bounded snapshot required')
    return out


class IntentView:
    """Turn-local label tables and the intent schema. Same rules as TurnChoices:
    validate first, exact enums, no fuzzy match, no raw-ID fallback."""

    def __init__(self, view):
        if type(view) is not dict:
            raise ValueError('bounded view required')
        self.view = deepcopy(view)
        self.players, self.destinations = {}, {}
        self.approach = {}
        for prefix, field, table in (('P', 'players', self.players), ('D', 'destinations', self.destinations)):
            for index, row in enumerate(self.view.get(field) or [], 1):
                if not isinstance(row, dict):
                    raise ValueError('bounded %s required' % field)
                label = prefix + str(index)
                if field == 'players':
                    table[label] = _word(row.get('name'), 64, 'player name')
                else:
                    table[label] = (_word(row.get('id'), 40, 'destination id'), _position(row))
                    if 'within' in row:
                        self.approach[label] = _num(row['within'], 1, 3, 'approach distance')
                row['id'] = label
        self.action = self.view.get('action') or {}

    def schema(self, *, memory_ids=(), recipe_lookup=False, skills=(), chat=False):
        choices = [dict(type='null')]
        if self.players:
            choices.append(obj(dict(action=enum(['follow']), player=enum(self.players))))
        if chat:
            choices.append(obj(dict(action=enum(['unsupported']))))
        else:
            choices.append(obj(dict(action=enum(['look']))))
        if self.destinations:
            choices.append(obj(dict(action=enum(['goto']), destination=enum(self.destinations),
                                    budget_seconds=dict(type='integer', minimum=30, maximum=600))))
        if not chat:
            choices.append(obj(dict(action=enum(['jump']))))
            choices.append(obj(dict(action=enum(['stop']))))
        if recipe_lookup:
            choices.append(obj(dict(action=enum(['check_recipe']), item=dict(type='string', minLength=1, maxLength=64),
                                    count=dict(type='integer', minimum=1, maximum=64))))
        observed_logs = [name for name, _ in self.destinations.values() if name.endswith('_log')]
        if 'collect_block' in skills and (not chat or observed_logs):
            choices.append(obj(dict(action=enum(['collect_block']),
                                    block=enum(observed_logs) if chat else
                                    dict(type='string', pattern=r'^[a-z0-9_]+_log$', maxLength=64))))
        if chat and 'craft' in skills:
            for item, count in (('oak_planks', 4), ('crafting_table', 1)):
                choices.append(obj(dict(action=enum(['craft']), item=enum([item]), count=dict(type='integer', minimum=count, maximum=count))))
        elif 'craft' in skills:
            choices.append(obj(dict(action=enum(['craft']),
                                    item=dict(type='string', pattern=r'^[a-z0-9_]+$', maxLength=64),
                                    count=dict(type='integer', minimum=1, maximum=64))))
        return envelope(choices, memory_ids)

    def decode(self, intent, *, skills=(), chat=False):
        validate(intent, self.schema(skills=skills, chat=chat)['properties']['intent'])
        if intent is None:
            return None
        result = deepcopy(intent)
        action = result['action']
        if action == 'follow':
            result['player'] = self.players[result['player']]
        elif action == 'look' and result.get('target'):
            if result['target'] not in self.players and result['target'] not in self.destinations:
                raise SchemaViolation('unknown look target')
            result['target'] = dict(player=self.players[result['target']]) if result['target'] in self.players \
                else dict(destination=self.destinations[result['target']][0])
        elif action == 'goto':
            ident, pos = self.destinations[result['destination']]
            result['target'] = ident
            result['position'] = dict(zip('xyz', pos))
            if result['destination'] in self.approach:
                result['within'] = self.approach[result['destination']]
        return result


def read_recipe(port, token, item, count):
    """Read the authenticated Mineflayer loopback endpoint without following redirects."""
    if (not isinstance(item, str) or not re.fullmatch(r'[a-z0-9_]{1,64}', item)
            or type(count) is not int or not 1 <= count <= 64):
        raise ValueError('canonical item and count from 1 to 64 required')
    conn = HTTPConnection('127.0.0.1', port, timeout=2)
    try:
        conn.request('GET', '/recipe?' + urlencode(dict(item=item, count=count)),
                     headers={'Authorization': 'Bearer ' + token})
        with conn.getresponse() as response:
            if response.status != 200:
                raise OSError('Minecraft recipe lookup unavailable')
            body = response.read(4097)
        if len(body) > 4096:
            raise ValueError('bounded recipe response required')
        result = json.loads(body)
        if not isinstance(result, dict) or result.get('ok') is not True:
            raise ValueError('invalid recipe response')
        return result.get('facts')
    except HTTPException as error:
        raise OSError('Minecraft recipe lookup unavailable') from error
    finally:
        conn.close()


def decide(core, question, state, *, recipe_lookup=None, skills=(), chat=False):
    """Run a Minecraft turn through the existing Core, with at most one read-only lookup.

    The trusted game adapter supplies the state and optional recipe lookup. Only the
    returned native intent goes to dispatch; intermediate tool requests and speech do not.
    """
    if not isinstance(question, str) or not question.strip() or len(question) > 1200:
        raise ValueError('bounded Minecraft question required')
    view = IntentView(state)
    context = json.dumps(dict(
        state=snapshot(view.view), players=list(view.players.items()),
        destinations=[(label, *target) for label, target in view.destinations.items()],
        log_search_radius=state.get('log_search_radius'),
    ), ensure_ascii=False)
    prompt = ('Use only the offered actions and current game evidence. '
              'Never claim an action happened without a verified result.\n'
              f'CURRENT GAME ADAPTER: Minecraft\nMINECRAFT_STATE: {context}\nCURRENT_OWNER_REQUEST: {json.dumps(question, ensure_ascii=False)}')

    if chat:
        prompt += ('\nThis is an owner chat pilot. Ordinary conversation must return null intent and empty say. '
                   'For an explicit supported request, return the matching intent with empty say. '
                   'Use only actions offered by the schema. '
                   'For an explicit request you cannot perform, choose unsupported, with empty say. '
                   'Never substitute crafting for placing, picking up, or using a table. '
                   'For a request to craft a table select crafting_table even if materials are missing; '
                   'the adapter checks prerequisites. Never report task completion yourself.')

    if chat and state.get('log_search_radius'):
        prompt += ('\nMindcraft copy-world trial: when asked to explore or play, pick an available action '
                   'without requiring the owner to name a skill. Goto approaches the listed destination; '
                   'collect_block gathers an offered log. *_log destinations are observed logs, not guaranteed trees. No log destination '
                   'means no log found in loaded chunks inside log_search_radius, not no trees in the world. '
                   'Compass destinations are nearby places to explore; they are not confirmed paths.')
        walk_label = next((label for label, (name, _) in view.destinations.items()
                           if name in ('north', 'south', 'east', 'west')), None)
        if walk_label:
            example = dict(intent=dict(action='goto', destination=walk_label, budget_seconds=30),
                           say='', used_memory_ids=[])
            prompt += ('\nThe owner asking you to choose where to walk is an explicit movement request. '
                       'Choose one of the offered compass destinations yourself; do not ask for a direction. '
                       'Return a goto intent, not a speech reply. Example shape with a valid destination: '
                       + json.dumps(example))

    if skills and not chat:
        prompt += ('\nChoose at most one skill. craft takes an output item and desired output count. '
                   'collect_block picks up one nearby log. Prefer what is already in the bag. '
                   'Only gather logs if they are needed. Do not announce completion before inventory evidence.')

    def ask(turn_prompt, *, allow_lookup=False, facts_only=False):
        schema = envelope([dict(type='null')]) if facts_only else view.schema(recipe_lookup=allow_lookup, skills=skills, chat=chat)
        answer = core.call('think', dict(prompt=turn_prompt, world=True, world_name='minecraft',
                                         response_schema=schema, purpose='decision'))
        validate({key: answer[key] for key in schema['properties'] if key in answer}, schema)
        return answer

    decision_prompt = prompt
    if recipe_lookup is not None:
        decision_prompt += ('\nIf the request needs a recipe, choose check_recipe using the canonical '
                   'Minecraft item name and desired total count. This only reads facts.')
    answer = ask(decision_prompt, allow_lookup=recipe_lookup is not None)
    intent = answer['intent']
    if intent and intent['action'] == 'check_recipe':
        name, count = intent['item'], intent['count']
        facts = dict(item=name, count=count, status='unavailable')
        if re.fullmatch(r'[a-z0-9_]{1,64}', name):
            try:
                observed = recipe_lookup(name, count)
                if (isinstance(observed, dict) and observed.get('item') == name
                        and observed.get('count') == count and len(json.dumps(observed)) <= 2800):
                    facts = observed
            except (OSError, ValueError):
                pass
        answer = ask(prompt + '\nRECIPE_DATA (observation only): ' + json.dumps(facts) +
                     '\nUse these facts to explain ingredients and missing items. '
                     'Nearby does not mean reachable. Missing crafting data does not rule out other methods. '
                     'Do not guess a recipe or claim that anything was crafted.', facts_only=not skills)
    return dict(answer, intent=view.decode(answer['intent'], skills=skills, chat=chat))


class ActionGate:
    """One owner request at a time. Idle never preempts. Stop is immediate. A late result
    for a token that is no longer current is discarded, never promoted to truth."""

    def __init__(self, clock=None, epoch=None):
        import time
        import uuid
        self.clock = clock or time.monotonic
        # Tokens carry this process's boot id. Without it, a restart re-issues token 1 and a
        # stale outcome from the previous run can be accepted as the new action's truth.
        # A caller that forgets the epoch would silently get the old bug back, so one is
        # generated by default and plain int tokens no longer exist.
        if epoch is None:
            epoch = uuid.uuid4().hex[:8]
        if not isinstance(epoch, str) or not epoch or ':' in epoch:
            raise ValueError('epoch must be a short string without colons')
        self.epoch = epoch
        self.count = 0
        self.active = None
        self.status = 'idle'
        self.verified = False
        self.last = None
        self.discarded = 0
        self.superseded = 0

    def _token(self):
        return '{0}:{1}'.format(self.epoch, self.count)

    def current(self):
        return (self.active or {}).get('id')

    def owner_request(self, intent):
        self.count += 1
        token = self._token()
        self.active = dict(id=token, intent=deepcopy(intent), owner=True, started=self.clock())
        self.status, self.verified = 'running', False
        return token

    def idle_request(self, intent):
        if self.active is not None:
            raise IdleRefused('owner request in progress')
        return self.owner_request(intent)

    def stop(self, executor):
        """Ask the executor to stop, then believe only what it confirms.
        A cancel that cannot be confirmed is not a stop."""
        token = self.current()
        if token is None:
            return None
        confirmed = bool(executor.cancel(token))
        self.active = None
        self.verified = False
        self.status = 'stopped' if confirmed else 'stop_unconfirmed'
        self.last = dict(token=token, status=self.status, evidence={})
        return token

    def replace(self, executor, intent):
        """Cancel the running action before starting a new one. Refuse to stack:
        two live movements cannot be told apart by their results."""
        previous = self.current()
        if previous is not None:
            if not executor.cancel(previous):
                self.status = 'stuck'
                raise StopUnconfirmed('previous action could not be cancelled')
            self.superseded += 1
        return self.owner_request(intent)

    def report(self, token, outcome):
        """Record what the executor actually observed. Returns True only when the result
        is a verified success for the current token."""
        if type(outcome) is not dict:
            raise ValueError('bounded outcome required')
        status = outcome.get('status')
        if status not in VERIFIED + FAILED:
            raise ValueError('bounded outcome status required')
        current = (self.active or {}).get('id')
        if token is None or token != current:
            self.discarded += 1
            return False
        self.active = None
        self.last = dict(token=token, status=status, evidence=deepcopy(outcome.get('evidence') or {}))
        self.status = 'done' if status in VERIFIED else status
        self.verified = status in VERIFIED
        return self.verified

    def may_say(self, line, *, use_receipt=True):
        """A done-claim gets through only when the executor verified the outcome."""
        if not isinstance(line, str):
            raise ValueError('bounded line required')
        low = ' '.join(line.lower().split())
        if any(phrase in low for phrase in STOP_PHRASES):
            return use_receipt and self.status == 'stopped'
        claim = any(phrase in low for phrase in DONE_PHRASES)
        return (not claim) or (use_receipt and self.verified)


def _start(gate, executor, token, intent):
    """Start one action, and never leave the gate believing it is running when it never was."""
    try:
        executor.start(intent, token)
    except Exception:
        try:
            gate.report(token, {'status': 'failed', 'evidence': {'reason': 'start_refused'}})
        except ValueError:
            pass
        raise


def dispatch(gate, executor, intent, *, owner=True):
    """Wire one decision to the executor. A new owner request cancels the previous one
    first and refuses to start if that cancellation is unconfirmed; stop is immediate.
    A start the executor refuses is recorded as a failed outcome for its own token."""
    if not isinstance(intent, dict) or intent.get('action') not in ACTIONS:
        raise ValueError('bounded intent required')
    if intent['action'] == 'follow' and not isinstance(intent.get('player'), str):
        raise ValueError('follow requires a player')
    if intent['action'] == 'goto' and not isinstance(intent.get('target'), str):
        raise ValueError('goto requires a target')
    if intent['action'] == 'stop':
        return gate.stop(executor)
    if not owner:
        token = gate.idle_request(intent)
        _start(gate, executor, token, intent)
        return token
    token = gate.replace(executor, intent)
    _start(gate, executor, token, intent)
    return token
