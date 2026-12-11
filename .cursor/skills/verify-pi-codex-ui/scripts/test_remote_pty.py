"""Check when the remote PTY journey needs its PowerShell fixture."""
from pathlib import Path
import runpy
import unittest
from unittest.mock import patch


needs_powershell_fixture = runpy.run_path(Path(__file__).with_name('remote-pty.py'))['needs_powershell_fixture']


class PowerShellFixtureTest(unittest.TestCase):
    def test_uses_fixture_on_linux_and_macos_even_with_pwsh(self):
        with patch('shutil.which', return_value='/stub/pwsh') as which:
            for platform in ('linux', 'darwin'):
                with self.subTest(platform=platform):
                    self.assertTrue(needs_powershell_fixture(platform, '/stub'))
            which.assert_not_called()

    def test_uses_fixture_on_windows_without_a_powershell_executable(self):
        with patch('shutil.which', return_value=None):
            self.assertTrue(needs_powershell_fixture('win32', 'C:/tools'))

    def test_uses_native_tool_for_either_powershell_executable_on_windows(self):
        path = 'C:/tools'
        for executable in ('pwsh.exe', 'powershell.exe'):
            def which(name, *, path):
                return f'{path}/{name}' if name == executable else None

            with self.subTest(executable=executable), patch('shutil.which', side_effect=which):
                self.assertFalse(needs_powershell_fixture('win32', path))
