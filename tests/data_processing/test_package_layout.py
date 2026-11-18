"""Regression checks for the responsibility-based package layout."""
import importlib
from pathlib import Path
import subprocess
import sys
import unittest

import data_processing


MODULES = (
    'acquisition.cmems_sync',
    'preprocessing.cmems_preprocess',
    'detection.event_detection',
    'detection.compound_detection',
    'tracking.ocetrac_tracking',
    'tracking.evolution',
    'common.time_axis',
    'examples.demo_evolution',
)
ROOT = Path(__file__).resolve().parents[2]


class PackageLayoutTests(unittest.TestCase):
    def test_implementations_live_in_subpackages(self):
        for name in MODULES:
            with self.subTest(module=name):
                module = importlib.import_module(f'data_processing.{name}')
                self.assertEqual(Path(module.__file__).parent.name, name.split('.')[0])

    def test_package_root_has_no_wrapper_modules(self):
        root_modules = {path.name for path in (ROOT / 'data_processing').glob('*.py')}
        self.assertEqual(root_modules, {'__init__.py'})

    def test_public_api_still_exposes_canonical_objects(self):
        modules = [importlib.import_module(f'data_processing.{name}') for name in MODULES]
        for name in data_processing.__all__:
            with self.subTest(export=name):
                value = getattr(data_processing, name)
                self.assertTrue(any(getattr(module, name, None) is value for module in modules))

    def test_subpackage_cli_entry_points(self):
        for name in MODULES:
            if name in {'tracking.ocetrac_tracking', 'common.time_axis'}:
                continue  # These are libraries, not command-line entry points.
            with self.subTest(module=name):
                result = subprocess.run(
                    [sys.executable, '-B', '-m', f'data_processing.{name}', '--help'],
                    cwd=ROOT, capture_output=True, text=True, timeout=30,
                )
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertIn('usage:', result.stdout)
                self.assertNotIn('RuntimeWarning', result.stderr)


if __name__ == '__main__':
    unittest.main()
