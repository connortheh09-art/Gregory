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
        self.last_event = 0

    def _skip_backlog(self):
        """Adopt the body's current high-water mark without replaying it.

        A restarted body hands out low event ids again; a restarted Core hands out low
        tokens again. Either way the old backlog is not evidence about this run.
        """
        status, value = self.transport('GET', '/outcomes?since=0', None)
        if status != 200 or not isinstance(value, dict):
            return
        ids = [e['id'] for e in (value.get('events') or [])
               if isinstance(e, dict) and isinstance(e.get('id'), int)]
        self.last_event = max(ids) if ids else 0

    def _note_boot(self, value):
        boot = value.get('boot') if isinstance(value, dict) else None
        if not isinstance(boot, str) or not boot:
            return
        if self.boot is None or boot != self.boot:
            self.boot = boot
            self._skip_backlog()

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
        self._call('POST', '/act', to_body(intent, token))
        return token

    def cancel(self, token):
        """True only when the body reported cancellation of this exact token."""
        outcome = self._call('POST', '/stop', {}).get('outcome') or {}
        return outcome.get('token') == token and outcome.get('status') in ('cancelled', 'stopped')

    def pump(self, gate):
        """Feed every new outcome to the gate. Reports (token, accepted) pairs."""
        reported = []
        for event in self.outcomes():
            if not isinstance(event, dict):
                continue
            outcome = {
                'status': event.get('status'),
                'evidence': event.get('evidence') if isinstance(event.get('evidence'), dict) else {},
            }
            try:
                accepted = gate.report(event.get('token'), outcome)
            except ValueError:
                continue  # unbounded status: dropped, never promoted
            reported.append((event.get('token'), bool(accepted)))
        return reported
