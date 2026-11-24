"""Offline tests for the post action in the supervised decision contract."""
import json
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(ROOT), str(ROOT / 'deployments/oldpc')]

from gregory_core.decision_contract import (  # noqa: E402
    SchemaViolation, TurnChoices, post_hint, post_intents, validate,
)

VIEW = {'destinations': [], 'players': [], 'navigation_available': True,
        'heading': 0, 'current_task': None}
OFFERED = {'control': {'active': False}}


def schema(**kwargs):
    return TurnChoices(dict(VIEW)).schema(dict(VIEW), dict(OFFERED), **kwargs)


class PostIntentsTest(unittest.TestCase):
    def test_both_kinds_offered_when_available(self):
        choices = post_intents()
        self.assertEqual(len(choices), 1)
        self.assertEqual(choices[0]['properties']['kind']['enum'], ['summary', 'coordinates'])
        self.assertEqual(choices[0]['required'], ['action', 'kind'])

    def test_only_available_kinds_are_offered(self):
        choices = post_intents(('coordinates',))
        self.assertEqual(choices[0]['properties']['kind']['enum'], ['coordinates'])

    def test_nothing_offered_when_unavailable(self):
        self.assertEqual(post_intents(()), [])
        self.assertEqual(post_intents(None), [])

    def test_note_is_bounded(self):
        choice = post_intents()[0]
        self.assertEqual(choice['properties']['note']['maxLength'], 80)


class PostHintTest(unittest.TestCase):
    def test_hint_says_posting_not_posted(self):
        hint = post_hint()
        self.assertIn('posting it', hint)
        self.assertIn('never say it is posted', hint)

    def test_hint_absent_when_unavailable(self):
        self.assertEqual(post_hint(()), '')


class SchemaOfferingTest(unittest.TestCase):
    def test_post_absent_by_default(self):
        self.assertNotIn('"post"', json.dumps(schema()))

    def test_post_offered_when_available(self):
        self.assertIn('"post"', json.dumps(schema(post=('summary', 'coordinates'))))

    def test_internal_turns_never_offer_post(self):
        self.assertNotIn('"post"', json.dumps(schema(internal=True, post=('summary',))))


class PostDecodeTest(unittest.TestCase):
    def setUp(self):
        self.envelope = schema(post=('summary', 'coordinates'))

    def test_valid_post_passes_validation(self):
        validate({'action': 'post', 'kind': 'summary'}, self.envelope['properties']['intent'])

    def test_note_under_limit_passes(self):
        validate({'action': 'post', 'kind': 'coordinates', 'note': 'Ran the walk test'},
                 self.envelope['properties']['intent'])

    def test_unknown_kind_is_rejected(self):
        with self.assertRaises(SchemaViolation):
            validate({'action': 'post', 'kind': 'everything'}, self.envelope['properties']['intent'])

    def test_kind_not_offered_is_rejected(self):
        narrow = schema(post=('summary',))
        with self.assertRaises(SchemaViolation):
            validate({'action': 'post', 'kind': 'coordinates'}, narrow['properties']['intent'])

    def test_long_note_is_rejected(self):
        with self.assertRaises(SchemaViolation):
            validate({'action': 'post', 'kind': 'summary', 'note': 'x' * 81},
                     self.envelope['properties']['intent'])

    def test_decode_returns_the_action_unchanged(self):
        action = {'action': 'post', 'kind': 'summary', 'note': 'test'}
        self.assertEqual(TurnChoices(dict(VIEW)).decode(action, self.envelope), action)


if __name__ == '__main__':
    unittest.main()
