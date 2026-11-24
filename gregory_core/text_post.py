"""Deterministic text-post composition for the Discord text surface (v1).

Pure functions: no transport, no Core, no memory writes, no clock reads.
The decision picks the *kind*; this module writes the words and the numbers,
so a posted figure can only come from a snapshot or a recorded row.

Contract (see references/DISCORD_TEXT_V1_DRAFT_2026-11-24.md):
  - kind is 'summary' or 'coordinates', nothing else is accepted
  - a note is optional, <= 80 chars, and may not contain digits
  - stale telemetry yields "position unavailable (Ns old)", never the numbers
  - summary rows exclude DMs, silent turns, listen turns and force rows
"""
from __future__ import annotations

import asyncio
import concurrent.futures
import inspect
import json
import math
import os
import queue
import threading
import urllib.error
import urllib.parse
import urllib.request

KINDS = ('summary', 'coordinates')
NOTE_MAX = 80
STALE_SECONDS = 10.0
MIN_POST_SECONDS = 4.0
POSTER_TIMEOUT = 2.5
ROW_TEXT_MAX = 200
SUMMARY_ROWS = 12

NOTHING_RECORDED = 'Nothing recorded recently.'

POST_VERBS = ('post', 'posting', 'publish', 'share')
POST_OBJECTS = ('summary', 'recap', 'update', 'coordinates', 'position', 'where you are',
                'what we did', 'everything we did')
POST_NEGATIONS = ('not', "don't", 'dont', 'never', 'no need')


def asked_to_post(text):
    """Code gate for the explicit ask: an owner request to post, not idle talk.

    "Gregory, post a summary" passes; "maybe we should post this at some point"
    does not (no object); "don't post the summary" is refused (negation).
    """
    words = ' '.join(str(text or '').lower().split())
    if not words:
        return False
    tokens = words.split()
    verb_at = next((i for i, word in enumerate(tokens)
                    if word.strip('.,!?') in POST_VERBS), None)
    if verb_at is None:
        return False
    if any(word.strip('.,!?') in POST_NEGATIONS for word in tokens[max(0, verb_at - 3):verb_at]):
        return False
    return any(phrase in words for phrase in POST_OBJECTS)


class PostRefused(ValueError):
    """A post action the caller must refuse instead of guessing at."""


def check_kind(kind):
    if kind not in KINDS:
        raise PostRefused(f'unknown post kind: {kind!r}')
    return kind


def _note_text(note):
    """Optional lead-in from the decision. Returns (text, dropped_reason).

    A note containing digits is *dropped*, not fatal: the post still goes out
    with sourced numbers only. The caller journals the drop.
    """
    if note is None:
        return '', ''
    text = ' '.join(str(note).split())
    if any(ch.isdigit() for ch in text):
        return '', 'digits'
    if len(text) > NOTE_MAX:
        text = text[:NOTE_MAX].rstrip()
    return text, ''


ALLOWED_SCOPES = ('voice', 'game')


def _number(value):
    value = float(value)
    if value == int(value):
        return str(int(value))
    return f'{value:.1f}'


def coordinates_body(snapshot, *, snapshot_at, now, max_age=STALE_SECONDS):
    """Position line from a telemetry snapshot, or an explicit staleness line."""
    if not isinstance(snapshot, dict):
        raise PostRefused('no snapshot to read position from')
    position = snapshot.get('current_position')
    if not isinstance(position, (list, tuple)) or len(position) != 3:
        raise PostRefused('snapshot has no current_position')
    if snapshot_at is None:
        raise PostRefused('snapshot age is unknown')
    try:
        coords = [float(value) for value in position]
    except (TypeError, ValueError) as error:
        raise PostRefused(f'position is not numeric: {error}') from error
    if not all(math.isfinite(value) for value in coords):
        raise PostRefused('position is not finite')
    age = float(now) - float(snapshot_at)
    if age < 0:
        age = 0.0
    if age > max_age:
        return f'position unavailable ({int(round(age))}s old)'
    x, y, z = (_number(v) for v in coords)
    return f'Position: {x}, {y}, {z}.'


def _usable(row):
    """Allowlist, not denylist: only rows we can positively attribute to an allowed source."""
    if not isinstance(row, dict):
        return None
    scope = row.get('scope')
    if scope in ALLOWED_SCOPES:
        pass
    elif scope == 'channel' and row.get('owner') is True:
        pass
    else:
        return None
    if row.get('kind') in ('force_stop', 'force_back'):
        return None
    text = ' '.join(str(row.get('text') or '').split())
    if not text or text == '[listen]':
        return None
    speaker = ' '.join(str(row.get('speaker') or '').split()) or 'Someone'
    return f'{speaker}: {text[:ROW_TEXT_MAX]}'


def summary_body(rows, *, limit=SUMMARY_ROWS):
    """Deterministic recap of the allowed rows, oldest first."""
    lines = [line for line in (_usable(row) for row in (rows or ())) if line]
    if not lines:
        return NOTHING_RECORDED
    return '\n'.join(lines[-limit:])


def compose_detail(action, *, snapshot=None, snapshot_at=None, now=0.0,
                   rows=(), max_age=STALE_SECONDS):
    """Body plus any note that had to be dropped. Same inputs, same output."""
    if not isinstance(action, dict):
        raise PostRefused('post action must be a mapping')
    kind = check_kind(action.get('kind'))
    note, dropped = _note_text(action.get('note'))
    if kind == 'coordinates':
        body = coordinates_body(snapshot, snapshot_at=snapshot_at, now=now, max_age=max_age)
    else:
        body = summary_body(rows)
    return dict(body=f'{note}\n{body}' if note else body, note_dropped=dropped)


def compose(action, *, snapshot=None, snapshot_at=None, now=0.0,
            rows=(), max_age=STALE_SECONDS):
    """Full post body for one action. Same inputs, byte-identical output."""
    return compose_detail(action, snapshot=snapshot, snapshot_at=snapshot_at, now=now,
                         rows=rows, max_age=max_age)['body']


class ChannelTransport:
    """discord.py transport that can send with no reply reference.

    The pilot's transport does `int(reply_to)` and `nonce=int(reply_to)`, so a
    None reference raises TypeError before anything is sent. This one only
    builds a reference and a nonce when it was given one, and always sends
    with mentions disabled.
    """

    def __init__(self, client, *, guild_id=None, mentions_none=None):
        if client is None or not hasattr(client, 'get_channel'):
            raise ValueError('discord client required')
        if mentions_none is None:
            raise ValueError('mentions_none is required: pass discord.AllowedMentions.none()')
        self.client = client
        self.guild_id = guild_id
        self.mentions_none = mentions_none

    async def send(self, channel, body, *, reply_to=None, allowed_mentions=False):
        """Post-only: no reply reference, no nonce, mentions always disabled."""
        if allowed_mentions:
            raise ValueError('mentions forbidden')
        if reply_to is not None:
            raise ValueError('post transport never sends a reply reference')
        target = self.client.get_channel(int(channel))
        if target is None:
            raise ConnectionError('allowlisted channel unavailable')
        message = await target.send(body, allowed_mentions=self.mentions_none,
                                    mention_author=False)
        return str(message.id)


def transport_timeout(budget, *, poster_timeout=POSTER_TIMEOUT):
    """Transport deadline that always sits between the poster's wait and the budget.

    The budget is floored at MIN_POST_SECONDS, so `poster < transport < budget`
    holds for every accepted `--post-seconds` instead of only for the default.
    """
    budget = max(float(budget), MIN_POST_SECONDS)
    timeout = min(budget * 0.8, 4.0)
    if not (poster_timeout < timeout < budget):
        raise ValueError('post budget too small for the poster timeout')
    return timeout


class HttpPostTransport:
    """Relays a post to the loopback poster. Synchronous, no gateway, no Core.

    The channel argument is advisory: the poster owns the destination and
    ignores it. `timeout` must stay under the lane's `send_seconds`, and a
    refused connection is an ordinary failed post — the executor journals it.
    """

    def __init__(self, url, secret, *, timeout=4.0, opener=None, header='X-Poster-Secret'):
        parsed = urllib.parse.urlsplit(str(url or ''))
        if (parsed.scheme != 'http' or parsed.hostname != '127.0.0.1'
                or parsed.username is not None or parsed.password is not None):
            raise ValueError('poster endpoint must be http://127.0.0.1 with no userinfo')
        if not secret:
            raise ValueError('poster secret required')
        if not 0 < float(timeout) < 10:
            raise ValueError('poster timeout must be under the send budget')
        self.url = str(url)
        self.secret = str(secret)
        self.timeout = float(timeout)
        self.header = header
        self._opener = opener or urllib.request.urlopen

    def send(self, channel, body):
        payload = json.dumps(dict(body=body)).encode('utf8')
        request = urllib.request.Request(self.url, data=payload, method='POST', headers={
            'Content-Type': 'application/json', self.header: self.secret})
        with self._opener(request, timeout=self.timeout) as response:
            raw = response.read().decode('utf8')
        try:
            return json.loads(raw).get('message_id') or ''
        except ValueError:
            raise ValueError('poster returned non-JSON')


class AsyncTransportAdapter:
    """Adapts the real Discord transport signature to `send(channel, body)`.

    `tools/gregory_discord_text.py` sends with `reply_to` and `allowed_mentions`
    keyword-only. Every post therefore goes out with no reply reference and
    `allowed_mentions=False`, so a transcript containing "@everyone" pings nobody.
    """

    def __init__(self, transport, *, reply_to=None):
        if transport is None or not hasattr(transport, 'send'):
            raise ValueError('transport with send(...) required')
        self.transport = transport
        self.reply_to = reply_to

    def send(self, channel, body):
        return self.transport.send(channel, body, reply_to=self.reply_to,
                                   allowed_mentions=False)


def snapshot_from_state(state):
    """Telemetry snapshot from the bridge's raw state, not from the model context.

    `game_authority.context(state)` holds recent/observations only; position and
    serverTime live on `state` itself.
    """
    state = state if isinstance(state, dict) else {}
    position = state.get('pos')
    if isinstance(position, dict):
        position = [position.get(axis) for axis in ('x', 'y', 'z')]
    if isinstance(position, (list, tuple)) and len(position) == 3:
        snapshot = {'current_position': list(position)}
    else:
        snapshot = {}
    return snapshot, state.get('serverTime')


def run_bounded(executor, action, *, seconds, loop=None, **kwargs):
    """`arun` under a hard deadline, on the caller's loop when given one.

    discord.py's HTTP session belongs to `client.loop`; a fresh `asyncio.run`
    would build a second loop and fail there, so callers pass it in.
    """
    coro = executor.arun(action, **kwargs)
    if loop is not None:
        future = asyncio.run_coroutine_threadsafe(coro, loop)
        try:
            return future.result(timeout=float(seconds))
        except (concurrent.futures.TimeoutError, TimeoutError):
            future.cancel()
            return executor.mark_failed('Timeout')

    async def attempt():
        return await asyncio.wait_for(coro, timeout=float(seconds))

    try:
        return asyncio.run(attempt())
    except (asyncio.TimeoutError, TimeoutError):
        return executor.mark_failed('Timeout')


class PostDispatcher:
    """Sends posts off the speech path and reports outcomes through the journal.

    `submit` returns immediately with a pending outcome; the worker journals
    `post_sent` / `post_failed` later, which the lane surfaces on a later turn.
    """

    def __init__(self, executor, *, seconds=5.0, loop=None, log=None):
        self.executor = executor
        self.seconds = float(seconds)
        self.loop = loop
        self.log = log or (lambda message: None)
        self._queue = queue.Queue()
        self._worker = threading.Thread(target=self._work, name='post-dispatch', daemon=True)
        self._stopped = threading.Event()
        self._worker.start()

    def pending_outcome(self, action):
        return dict(state='pending', body='', error='', channel=self.executor.channel,
                    kind=(action or {}).get('kind'))

    def submit(self, action, *, on_done=None, **kwargs):
        """Queue a post. `on_done` receives the real outcome from the worker."""
        self._queue.put((action, kwargs, on_done))
        return self.pending_outcome(action)

    def _work(self):
        while not self._stopped.is_set():
            try:
                action, kwargs, on_done = self._queue.get(timeout=0.2)
            except queue.Empty:
                continue
            try:
                outcome = run_bounded(self.executor, action, seconds=self.seconds,
                                      loop=self.loop, **kwargs)
                self.log(f"post {outcome.get('state')}: {outcome.get('error') or 'ok'}")
                if on_done is not None:
                    try: on_done(outcome)
                    except Exception as error: self.log(f'post callback failed: {type(error).__name__}')
            except Exception as error:  # a dispatcher must not die on one bad post
                self.log(f'post dispatch failed: {type(error).__name__}')
                if on_done is not None:
                    try: on_done(dict(state='failed', error=type(error).__name__, body='',
                                      channel=getattr(self.executor, 'channel', '')))
                    except Exception: pass

    def close(self, timeout=2.0):
        self._stopped.set()
        self._worker.join(timeout)


class PostExecutor:
    """Composes and sends one post against a plain transport handle.

    The handle only needs `send(channel, body)` — synchronous, or awaitable when
    you call `arun()`. `run()` rejects an awaitable result as failed rather than
    reporting a coroutine as a delivered post. Nothing here knows about the
    bridge, the Core, or Discord: that is what lets the same executor run on the
    always-on Core host later.

    A refusal or a failed send never raises to the caller; it returns an
    outcome with state 'refused' or 'failed' and journals it, so a spoken
    turn that promised "posting it" can be corrected on the next turn.
    """

    def __init__(self, transport, *, channel, journal=None, max_age=STALE_SECONDS):
        if transport is None or not hasattr(transport, 'send'):
            raise ValueError('transport with send(channel, body) required')
        if not channel:
            raise ValueError('post channel required')
        self.transport = transport
        self.channel = str(channel)
        self.max_age = float(max_age)
        self._journal = journal or (lambda kind, row: None)

    def _record(self, kind, **row):
        try:
            self._journal(kind, row)
        except Exception:  # journaling must never break a turn
            pass

    def _prepare(self, action, snapshot, snapshot_at, now, rows):
        """Compose first; a refusal never reaches the transport."""
        try:
            detail = compose_detail(action, snapshot=snapshot, snapshot_at=snapshot_at,
                                    now=now, rows=rows, max_age=self.max_age)
        except PostRefused as error:
            safe = action if isinstance(action, dict) else {'value': repr(action)}
            self._record('post_refused', reason=str(error), action=safe)
            return None, dict(state='refused', body='', error='refused', reason=str(error),
                              channel=self.channel)
        if detail['note_dropped']:
            self._record('note_dropped', reason=detail['note_dropped'], channel=self.channel)
        return detail['body'], None

    def _sent(self, body, result):
        receipt = '' if result is None else str(result)
        self._record('post_sent', receipt=receipt, body=body, channel=self.channel)
        return dict(state='sent', body=body, error='', receipt=receipt, channel=self.channel)

    def _failed(self, body, error, category=None):
        category = category or type(error).__name__
        self._record('post_failed', error=category, body=body, channel=self.channel)
        return dict(state='failed', body=body, error=category, channel=self.channel)

    def mark_failed(self, category, body=''):
        """Journal a failure decided outside the send (a deadline, for instance)."""
        return self._failed(body, RuntimeError(category), category=category)

    def run(self, action, *, snapshot=None, snapshot_at=None, now=0.0, rows=()):
        """Synchronous transports only. An awaitable send is closed and failed."""
        body, early = self._prepare(action, snapshot, snapshot_at, now, rows)
        if early is not None:
            return early
        try:
            result = self.transport.send(self.channel, body)
        except Exception as error:
            return self._failed(body, error)
        if inspect.isawaitable(result):
            closer = getattr(result, 'close', None)
            if callable(closer):
                closer()
            return self._failed(body, RuntimeError('awaitable transport needs arun()'),
                                category='AsyncTransportUnsupported')
        return self._sent(body, result)

    async def arun(self, action, *, snapshot=None, snapshot_at=None, now=0.0, rows=()):
        """Awaitable transports. A send that fails or raises is journaled, not raised."""
        body, early = self._prepare(action, snapshot, snapshot_at, now, rows)
        if early is not None:
            return early
        try:
            result = self.transport.send(self.channel, body)
            if inspect.isawaitable(result):
                result = await result
        except Exception as error:
            return self._failed(body, error)
        return self._sent(body, result)
