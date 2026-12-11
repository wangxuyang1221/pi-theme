"""Cover profile selection and preservation of existing first-run settings."""
import json
import os
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import Mock, patch

from host_first_run import SEED, ensure_seed, resolve_agent_dir


class HostFirstRunTests(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(TemporaryDirectory(prefix='pi-first-run-')))
        self.cwd = self.root / 'workspace'
        self.agent = self.root / 'agent'
        self.settings = self.agent / 'settings.json'
        self.env = {'PI_CODING_AGENT_DIR': str(self.agent)}

    def test_uses_the_environment_profile_by_default(self):
        self.assertEqual(resolve_agent_dir([], self.env, self.cwd), self.agent)

    def test_explicit_profile_does_not_consult_environment(self):
        env = Mock()
        self.assertEqual(resolve_agent_dir(['--agent-dir', str(self.agent)], env, self.cwd), self.agent)
        self.assertEqual(env.mock_calls, [])

    def test_last_explicit_profile_wins(self):
        args = ['--agent-dir', 'first', '--agent-dir', 'second']
        self.assertEqual(resolve_agent_dir(args, self.env, self.cwd), self.cwd / 'second')

    def test_stops_at_end_of_options(self):
        args = ['--agent-dir', 'first', '--', '--agent-dir', 'ignored', '--agent-dir']
        self.assertEqual(resolve_agent_dir(args, self.env, self.cwd), self.cwd / 'first')
        self.assertEqual(resolve_agent_dir(args[2:], self.env, self.cwd), self.agent)

    def test_consumes_end_of_options_as_a_directory_value(self):
        args = ['--agent-dir', '--', '--agent-dir', 'second']
        self.assertEqual(resolve_agent_dir(args, self.env, self.cwd), self.cwd / 'second')

    def test_resolves_relative_paths_against_child_workspace(self):
        args = ['--agent-dir', '../agent']
        self.assertEqual(resolve_agent_dir(args, self.env, self.cwd), self.agent)
        self.assertEqual(resolve_agent_dir([], {'PI_CODING_AGENT_DIR': '../agent'}, self.cwd), self.agent)

    def test_expands_tilde_using_child_home(self):
        child_home = self.root / 'home'
        self.env['HOME'] = str(child_home)
        self.assertEqual(resolve_agent_dir(['--agent-dir', '~'], self.env, self.cwd), child_home)
        self.assertEqual(resolve_agent_dir(['--agent-dir', '~/agent'], self.env, self.cwd), child_home / 'agent')

    def test_expands_tilde_using_process_home_if_child_home_is_absent(self):
        with patch.dict(os.environ, HOME=str(self.root)):
            self.assertEqual(resolve_agent_dir(['--agent-dir', '~/agent'], self.env, self.cwd), self.agent)

    def test_ignores_equals_form(self):
        args = ['--agent-dir=ignored']
        self.assertEqual(resolve_agent_dir(args, self.env, self.cwd), self.agent)

    def test_rejects_missing_or_empty_directory(self):
        for args in (['--agent-dir'], ['--agent-dir', ''], ['--agent-dir', 'first', '--agent-dir']):
            with self.subTest(args=args), self.assertRaisesRegex(ValueError, '--agent-dir requires a directory'):
                resolve_agent_dir(args, self.env, self.cwd)

    def test_seeding_explicit_profile_leaves_decoy_untouched(self):
        decoy = self.root / 'decoy'
        decoy.mkdir()
        sentinel = decoy / 'settings.json'
        contents = b'{"theme":"decoy"}\n'
        sentinel.write_bytes(contents)
        observed_paths = (decoy, sentinel)
        for path in observed_paths:
            # Reading advances atime even on relatime mounts when it is older than mtime.
            os.utime(path, ns=(946684800_000_000_000, path.stat().st_mtime_ns))
        before = [(path.stat().st_atime_ns, path.stat().st_mtime_ns) for path in observed_paths]

        target = resolve_agent_dir(['--agent-dir', str(self.agent)], {'PI_CODING_AGENT_DIR': str(decoy)}, self.cwd)
        self.assertEqual(ensure_seed(target), sorted(SEED))

        self.assertEqual([(path.stat().st_atime_ns, path.stat().st_mtime_ns) for path in observed_paths], before)
        self.assertEqual(list(decoy.iterdir()), [sentinel])
        self.assertEqual(sentinel.read_bytes(), contents)

    def test_creates_missing_settings(self):
        self.assertEqual(ensure_seed(self.agent), sorted(SEED))
        self.assertEqual(json.loads(self.settings.read_text()), SEED)

    def test_fills_missing_keys_and_preserves_unrelated_settings(self):
        self.agent.mkdir()
        current = {'quietStartup': False, 'theme': 'custom'}
        self.settings.write_text(json.dumps(current))
        self.assertEqual(ensure_seed(self.agent), sorted(SEED))
        self.assertEqual(json.loads(self.settings.read_text()), {**current, **SEED})

    def test_leaves_invalid_settings_intact(self):
        self.agent.mkdir()
        for contents in (b'{broken', b'\xff', b'[]', b'null'):
            with self.subTest(contents=contents):
                self.settings.write_bytes(contents)
                self.assertIsNone(ensure_seed(self.agent))
                self.assertEqual(self.settings.read_bytes(), contents)

    def test_returns_none_when_settings_cannot_be_read(self):
        self.settings.mkdir(parents=True)
        self.assertIsNone(ensure_seed(self.agent))
        self.assertTrue(self.settings.is_dir())

    def test_preserves_explicit_false_and_true_without_writing(self):
        self.agent.mkdir()
        for value in (False, True):
            with self.subTest(value=value):
                contents = json.dumps({**SEED, 'radiusIntroShown': value}, indent=2) + '\n'
                self.settings.write_text(contents)
                with patch.object(Path, 'write_text', side_effect=AssertionError('Settings were rewritten')):
                    self.assertEqual(ensure_seed(self.agent), [])
                self.assertEqual(self.settings.read_text(), contents)

    def test_second_call_is_idempotent(self):
        self.assertEqual(ensure_seed(self.agent), sorted(SEED))
        with patch.object(Path, 'write_text', side_effect=AssertionError('Settings were rewritten')):
            self.assertEqual(ensure_seed(self.agent), [])
        self.assertEqual(json.loads(self.settings.read_text()), SEED)
