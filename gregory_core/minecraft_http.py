"""Loopback seam between the Python ActionGate and the Node body over HTTP.

The gate decides what may be said and which intent is current; this module only carries
bytes. Two rules keep it honest:

* a stop is confirmed only by the body reporting cancellation for *that* token
* an outcome that cannot be bounded is dropped, never promoted to truth
"""
from __future__ import annotations

import json
import urllib.error
import urllib.request


class ExecutorRefused(RuntimeError):
    """The body refused, was unreachable, or answered outside the contract."""


def _position(value):
    if (isinstance(value, dict) and set(value) == {'x', 'y', 'z'}
            and all(isinstance(value[k], (int, float)) and not isinstance(value[k], bool)
                    for k in ('x', 'y', 'z'))):
        return {'x': float(value['x']), 'y': float(value['y']), 'z': float(value['z'])}
    raise ExecutorRefused('numeric position {x,y,z} required')


def to_body(intent, token):
    """Translate a gate intent into the body's wire shape, or refuse.

    Names are refused rather than guessed: the adapter has no landmark table, so a string
    target would silently become the wrong place to walk to.
    """
    if not isinstance(intent, dict):
        raise ExecutorRefused('bounded intent required')
    action = intent.get('action')
    wire = {'action': action}
    if action == 'goto':
        wire['position'] = _position(intent.get('position', intent.get('target')))
        if 'within' in intent:
            wire['within'] = intent['within']
    elif action == 'follow':
        entity = intent.get('entity', intent.get('player'))
        if not isinstance(entity, str) or not entity.strip():
            raise ExecutorRefused('follow needs a player name')
        wire['entity'] = entity
        if 'range' in intent:
            wire['range'] = intent['range']
    elif action == 'look':
        wire['point'] = _position(intent.get('point'))
    elif action == 'jump':
        pass
    else:
        raise ExecutorRefused('unsupported action ' + str(action))
    return {'token': token, 'intent': wire}


class HttpExecutor:
    """Executor side of `gregory_core.minecraft.dispatch`."""

    def __init__(self, base_url, token, transport=None, timeout=5.0):
        if not isinstance(token, str) or len(token) < 16:
            raise ValueError('bounded token required')
        if not isinstance(base_url, str) or not base_url.startswith('http'):
            raise ValueError('base_url must be http(s)')
        self.base_url = base_url.rstrip('/')
        self.token = token
        self.timeout = timeout
        self.transport = transport or self._urllib
        self.boot = None
        self.restarted = False
        self.last_event = 0
        self.token_boot = {}

    def _note_boot(self, value):
        boot = value.get('boot') if isinstance(value, dict) else None
        if not isinstance(boot, str) or not boot:
            return
        if self.boot is None:
            # First contact. Nothing was running before this client existed, so this is a
            # handshake, not a restart: treating it as one killed the first action of every
            # session as executor_restarted.
            self.boot = boot
            self.last_event = 0
            return
        if boot != self.boot:
            # A new body only has new events, so the old high-water mark is meaningless.
            # Resetting beats a cutoff: an instant outcome (jump, look) can already be in
            # the backlog when the new boot is first seen, and skipping by id would drop it.
            self.boot = boot
            self.last_event = 0
            self.restarted = True

    def _urllib(self, method, path, payload):
        data = None if payload is None else json.dumps(payload).encode('utf-8')
        request = urllib.request.Request(
            self.base_url + path, data=data, method=method,
            headers={'Authorization': 'Bearer ' + self.token, 'Content-Type': 'application/json'})
        try:
            with urllib.request.urlopen(request, timeout=self.timeout) as response:
                return response.status, json.loads(response.read() or b'{}')
        except urllib.error.HTTPError as error:
            return error.code, json.loads(error.read() or b'{}')
        except (urllib.error.URLError, OSError) as error:
            raise ExecutorRefused('executor unreachable: ' + str(error)) from None

    def _call(self, method, path, payload=None):
        status, value = self.transport(method, path, payload)
        if status == 401:
            raise ExecutorRefused('unauthorised')
        if not isinstance(value, dict) or value.get('ok') is not True:
            reason = (value or {}).get('error') if isinstance(value, dict) else 'malformed reply'
            raise ExecutorRefused(str(reason or 'executor refused'))
        self._note_boot(value)
        return value

    def state(self):
        return self._call('GET', '/state')

    def outcomes(self, since=None):
        since = self.last_event if since is None else since
        value = self._call('GET', '/outcomes?since=' + str(int(since)))
        events = value.get('events') or []
        for event in events:
            if isinstance(event, dict) and isinstance(event.get('id'), int):
                self.last_event = max(self.last_event, event['id'])
        return events

    def start(self, intent, token):
        if self.boot is None:
            # Learn the body's boot before the first dispatch, so an action started now is
            # attributed to the boot it actually ran on.
            self.state()
        self.token_boot[token] = self.boot
        self._call('POST', '/act', to_body(intent, token))
        return token

    def cancel(self, token):
        """True only when the body reported cancellation of this exact token."""
        outcome = self._call('POST', '/stop', {}).get('outcome') or {}
        return outcome.get('token') == token and outcome.get('status') in ('cancelled', 'stopped')

    def pump(self, gate):
        """Feed every new outcome from this Core run to the gate.

        Events from a previous epoch are dropped, and a body restart reports the action the
        restart killed as failed — the gate would otherwise wait forever on a token whose
        executor no longer exists.
        """
        events = self.outcomes()
        reported = []
        if self.restarted:
            self.restarted = False
            token = gate.current()
            # Only an action started on the old body died with it. An action that started on
            # this body, or one whose outcome is in this batch, must not be declared dead.
            present = any(isinstance(event, dict) and event.get('token') == token for event in events)
            older_boot = token is not None and self.token_boot.get(token) not in (None, self.boot)
            if token is not None and older_boot and not present:
                try:
                    gate.report(token, {'status': 'failed', 'evidence': {'reason': 'executor_restarted'}})
                    reported.append((token, False))
                except ValueError:
                    pass
        epoch = getattr(gate, 'epoch', None)
        for event in events:
            if not isinstance(event, dict):
                continue
            token = event.get('token')
            if epoch and not (isinstance(token, str) and token.startswith(epoch + ':')):
                continue  # an outcome from an earlier Core run
            outcome = {
                'status': event.get('status'),
                'evidence': event.get('evidence') if isinstance(event.get('evidence'), dict) else {},
            }
            try:
                accepted = gate.report(token, outcome)
            except ValueError:
                continue  # unbounded status: dropped, never promoted
            reported.append((token, bool(accepted)))
        return reported
