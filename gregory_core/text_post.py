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

KINDS = ('summary', 'coordinates')
NOTE_MAX = 80
STALE_SECONDS = 10.0
ROW_TEXT_MAX = 200
SUMMARY_ROWS = 12

NOTHING_RECORDED = 'Nothing recorded since the last summary.'


class PostRefused(ValueError):
    """A post action the caller must refuse instead of guessing at."""


def check_kind(kind):
    if kind not in KINDS:
        raise PostRefused(f'unknown post kind: {kind!r}')
    return kind


def clean_note(note):
    """Optional lead-in from the decision. No digits, so numbers stay sourced."""
    if note is None:
        return ''
    text = ' '.join(str(note).split())
    if any(ch.isdigit() for ch in text):
        raise PostRefused('note must not contain digits')
    if len(text) > NOTE_MAX:
        text = text[:NOTE_MAX].rstrip()
    return text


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
    age = float(now) - float(snapshot_at)
    if age < 0:
        age = 0.0
    if age > max_age:
        return f'position unavailable ({int(round(age))}s old)'
    x, y, z = (_number(v) for v in position)
    return f'Position: {x}, {y}, {z}.'


def _usable(row):
    if not isinstance(row, dict):
        return None
    if row.get('scope') == 'dm':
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


def compose(action, *, snapshot=None, snapshot_at=None, now=0.0,
            rows=(), max_age=STALE_SECONDS):
    """Full post body for one action. Same inputs, byte-identical output."""
    if not isinstance(action, dict):
        raise PostRefused('post action must be a mapping')
    kind = check_kind(action.get('kind'))
    note = clean_note(action.get('note'))
    if kind == 'coordinates':
        body = coordinates_body(snapshot, snapshot_at=snapshot_at, now=now, max_age=max_age)
    else:
        body = summary_body(rows)
    return f'{note}\n{body}' if note else body


class PostExecutor:
    """Composes and sends one post against a plain transport handle.

    The handle only needs `send(channel, body)` — synchronous or awaitable,
    returning anything truthy on success. Nothing here knows about the bridge,
    the Core, or Discord: that is what lets the same executor run on the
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

    def run(self, action, *, snapshot=None, snapshot_at=None, now=0.0, rows=()):
        try:
            body = compose(action, snapshot=snapshot, snapshot_at=snapshot_at,
                           now=now, rows=rows, max_age=self.max_age)
        except PostRefused as error:
            self._record('post_refused', reason=str(error), action=dict(action or {}))
            return dict(state='refused', body='', error='refused', reason=str(error),
                        channel=self.channel)
        try:
            result = self.transport.send(self.channel, body)
        except Exception as error:
            category = type(error).__name__
            self._record('post_failed', error=category, body=body, channel=self.channel)
            return dict(state='failed', body=body, error=category, channel=self.channel)
        self._record('post_sent', receipt=str(result or ''), body=body, channel=self.channel)
        return dict(state='sent', body=body, error='', receipt=str(result or ''),
                    channel=self.channel)
