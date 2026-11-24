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
import inspect
import math

KINDS = ('summary', 'coordinates')
NOTE_MAX = 80
STALE_SECONDS = 10.0
ROW_TEXT_MAX = 200
SUMMARY_ROWS = 12

NOTHING_RECORDED = 'Nothing recorded since the last summary.'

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


def run_bounded(executor, action, *, seconds, **kwargs):
    """`arun` under a hard deadline. A timeout is a failed post, never a raise."""
    async def attempt():
        return await asyncio.wait_for(executor.arun(action, **kwargs), timeout=float(seconds))

    try:
        return asyncio.run(attempt())
    except (asyncio.TimeoutError, TimeoutError):
        return executor.mark_failed('Timeout')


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
