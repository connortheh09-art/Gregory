"""Offline tests for deterministic text-post composition (Discord text v1)."""
import unittest

from gregory_core import text_post
from gregory_core.text_post import PostRefused


SNAPSHOT = {'current_position': [120.25, -8.0, 340.5], 'heading': 'north'}


class CoordinatesTest(unittest.TestCase):
    def test_fresh_snapshot_posts_the_numbers(self):
        body = text_post.compose({'action': 'post', 'kind': 'coordinates'},
                                 snapshot=SNAPSHOT, snapshot_at=100.0, now=101.5)
        self.assertEqual(body, 'Position: 120.2, -8, 340.5.')

    def test_stale_snapshot_posts_age_not_numbers(self):
        body = text_post.compose({'action': 'post', 'kind': 'coordinates'},
                                 snapshot=SNAPSHOT, snapshot_at=100.0, now=112.0)
        self.assertEqual(body, 'position unavailable (12s old)')
        self.assertNotIn('120', body)

    def test_age_limit_is_configurable(self):
        body = text_post.compose({'action': 'post', 'kind': 'coordinates'},
                                 snapshot=SNAPSHOT, snapshot_at=100.0, now=140.0, max_age=60.0)
        self.assertEqual(body, 'Position: 120.2, -8, 340.5.')

    def test_missing_position_is_refused(self):
        with self.assertRaises(PostRefused):
            text_post.compose({'action': 'post', 'kind': 'coordinates'},
                              snapshot={}, snapshot_at=100.0, now=100.0)

    def test_unknown_age_is_refused(self):
        with self.assertRaises(PostRefused):
            text_post.compose({'action': 'post', 'kind': 'coordinates'},
                              snapshot=SNAPSHOT, snapshot_at=None, now=100.0)

    def test_future_timestamp_is_treated_as_fresh(self):
        body = text_post.compose({'action': 'post', 'kind': 'coordinates'},
                                 snapshot=SNAPSHOT, snapshot_at=110.0, now=100.0)
        self.assertTrue(body.startswith('Position:'))

    def test_non_numeric_position_is_refused(self):
        for position in (['a', 0, 0], [None, 0, 0], [{}, 0, 0]):
            with self.assertRaises(PostRefused):
                text_post.compose({'action': 'post', 'kind': 'coordinates'},
                                  snapshot={'current_position': position},
                                  snapshot_at=100.0, now=100.0)

    def test_non_finite_position_is_refused(self):
        for value in (float('nan'), float('inf'), float('-inf')):
            with self.assertRaises(PostRefused):
                text_post.compose({'action': 'post', 'kind': 'coordinates'},
                                  snapshot={'current_position': [value, 0.0, 0.0]},
                                  snapshot_at=100.0, now=100.0)


class SummaryTest(unittest.TestCase):
    ROWS = [
        {'speaker': 'Connor', 'text': 'run the stop test', 'scope': 'voice'},
        {'speaker': 'Gregory', 'text': 'stopped at eleven seconds', 'scope': 'voice'},
        {'speaker': 'Gregory', 'text': '[listen]', 'scope': 'voice'},
        {'speaker': 'Connor', 'text': 'a private thing', 'scope': 'dm'},
        {'speaker': 'Connor', 'text': 'an inbox secret', 'scope': 'inbox'},
        {'speaker': 'Sam', 'text': 'hi from the channel', 'scope': 'channel', 'owner': False},
        {'speaker': 'Connor', 'text': 'owner said this in channel', 'scope': 'channel', 'owner': True},
        {'speaker': 'Gregory', 'text': 'force stop', 'kind': 'force_stop'},
        {'speaker': 'Connor', 'text': 'now check the walk', 'scope': 'voice'},
    ]

    def test_only_allowed_rows_are_summarised(self):
        rows = [row for row in self.ROWS if row.get('text') != 'owner said this in channel']
        body = text_post.compose({'action': 'post', 'kind': 'summary'}, rows=rows)
        self.assertEqual(body, 'Connor: run the stop test\n'
                               'Gregory: stopped at eleven seconds\n'
                               'Connor: now check the walk')

    def test_unknown_scope_is_excluded(self):
        body = text_post.compose({'action': 'post', 'kind': 'summary'}, rows=self.ROWS)
        self.assertNotIn('inbox secret', body)

    def test_other_people_channel_rows_are_excluded(self):
        body = text_post.compose({'action': 'post', 'kind': 'summary'}, rows=self.ROWS)
        self.assertNotIn('Sam', body)

    def test_owner_channel_rows_are_included(self):
        body = text_post.compose({'action': 'post', 'kind': 'summary'}, rows=self.ROWS)
        self.assertIn('owner said this in channel', body)

    def test_rows_without_a_scope_are_excluded(self):
        body = text_post.compose({'action': 'post', 'kind': 'summary'},
                                 rows=[{'speaker': 'Connor', 'text': 'unattributed'}])
        self.assertEqual(body, text_post.NOTHING_RECORDED)

    def test_dm_text_never_reaches_a_summary(self):
        body = text_post.compose({'action': 'post', 'kind': 'summary'}, rows=self.ROWS)
        self.assertNotIn('private', body)

    def test_empty_window_says_so(self):
        body = text_post.compose({'action': 'post', 'kind': 'summary'}, rows=[])
        self.assertEqual(body, text_post.NOTHING_RECORDED)

    def test_all_filtered_rows_say_nothing_recorded(self):
        rows = [r for r in self.ROWS if r.get('scope') == 'dm' or r.get('kind')]
        body = text_post.compose({'action': 'post', 'kind': 'summary'}, rows=rows)
        self.assertEqual(body, text_post.NOTHING_RECORDED)

    def test_window_keeps_the_last_rows(self):
        rows = [{'speaker': 'Connor', 'text': f'line {i}', 'scope': 'voice'} for i in range(20)]
        body = text_post.compose({'action': 'post', 'kind': 'summary'}, rows=rows)
        lines = body.splitlines()
        self.assertEqual(len(lines), text_post.SUMMARY_ROWS)
        self.assertEqual(lines[-1], 'Connor: line 19')

    def test_whitespace_is_normalised(self):
        body = text_post.compose({'action': 'post', 'kind': 'summary'},
                                 rows=[{'speaker': 'Connor', 'text': '  spaced\tout  ', 'scope': 'voice'}])
        self.assertEqual(body, 'Connor: spaced out')


class NoteTest(unittest.TestCase):
    def test_note_prefixes_the_body(self):
        body = text_post.compose({'action': 'post', 'kind': 'summary', 'note': 'Ran the stop test'},
                                 rows=[{'speaker': 'Connor', 'text': 'go', 'scope': 'voice'}])
        self.assertEqual(body, 'Ran the stop test\nConnor: go')

    def test_note_with_digits_is_dropped_not_fatal(self):
        detail = text_post.compose_detail({'action': 'post', 'kind': 'summary', 'note': 'test 2'},
                                          rows=[{'speaker': 'Connor', 'text': 'go', 'scope': 'voice'}])
        self.assertEqual(detail['body'], 'Connor: go')
        self.assertEqual(detail['note_dropped'], 'digits')

    def test_long_note_is_capped(self):
        body = text_post.compose({'action': 'post', 'kind': 'summary', 'note': 'x' * 200},
                                 rows=[{'speaker': 'Connor', 'text': 'go', 'scope': 'voice'}])
        first = body.splitlines()[0]
        self.assertEqual(len(first), text_post.NOTE_MAX)

    def test_blank_note_is_omitted(self):
        body = text_post.compose({'action': 'post', 'kind': 'summary', 'note': '   '},
                                 rows=[{'speaker': 'Connor', 'text': 'go', 'scope': 'voice'}])
        self.assertEqual(body, 'Connor: go')


class ContractTest(unittest.TestCase):
    def test_unknown_kind_is_refused(self):
        with self.assertRaises(PostRefused):
            text_post.compose({'action': 'post', 'kind': 'everything'})

    def test_missing_kind_is_refused(self):
        with self.assertRaises(PostRefused):
            text_post.compose({'action': 'post'})

    def test_non_mapping_is_refused(self):
        with self.assertRaises(PostRefused):
            text_post.compose('post a summary')

    def test_note_drop_is_reported_without_losing_the_body(self):
        detail = text_post.compose_detail(
            {'action': 'post', 'kind': 'coordinates', 'note': 'at the north tower, floor 3'},
            snapshot=SNAPSHOT, snapshot_at=100.0, now=101.0)
        self.assertEqual(detail['body'], 'Position: 120.2, -8, 340.5.')
        self.assertEqual(detail['note_dropped'], 'digits')

    def test_render_is_byte_identical(self):
        args = dict(snapshot=SNAPSHOT, snapshot_at=100.0, now=101.0,
                    rows=SummaryTest.ROWS)
        first = text_post.compose({'action': 'post', 'kind': 'summary'}, **args)
        second = text_post.compose({'action': 'post', 'kind': 'summary'}, **args)
        self.assertEqual(first, second)
        self.assertEqual(first.encode('utf8'), second.encode('utf8'))


if __name__ == '__main__':
    unittest.main()
