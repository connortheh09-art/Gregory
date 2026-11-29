from pathlib import Path
import sys
import unittest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from gregory_core import persona as p

PROFILE = {'persona': None}


class WorldGuideTests(unittest.TestCase):
    def test_minecraft_guide_exists_and_is_not_gmod(self):
        guide = p.guide('minecraft')
        self.assertIn('state block is exact', guide)
        self.assertIn('Stop is obeyed immediately', guide)
        self.assertNotIn('Garry', guide)

    def test_world_name_selects_the_named_block(self):
        system = p.speech_system(PROFILE, surface_name='voice', world=True, world_name='minecraft')
        self.assertIn('Minecraft world', system)
        self.assertNotIn('Garry', system)

    def test_generic_guide_is_unchanged_for_gmod_and_bare_calls(self):
        plain = p.guide()
        self.assertIn('state block is exact', plain)
        self.assertNotIn('Minecraft world', plain)
        # An unknown world falls back to the generic block rather than going guide-less.
        self.assertEqual(p.guide('nowhere'), plain)

    def test_no_world_means_no_guide_at_all(self):
        bare = p.speech_system(PROFILE)
        self.assertNotIn('Minecraft world', bare)
        self.assertNotIn('state block is exact', bare)


if __name__ == '__main__':
    unittest.main()
