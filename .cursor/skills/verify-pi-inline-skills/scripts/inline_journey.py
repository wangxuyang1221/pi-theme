"""Isolated stock-Pi PTY journey for inline-skills, alone or combined with a theme plugin."""
import hashlib
import json
import re
import shutil
import subprocess
import sys
import tarfile
import time
from collections import namedtuple
from pathlib import Path
from unittest.mock import patch

import pyte
from wcwidth import wcwidth

BASE = Path(__file__).resolve().parent
REPO = BASE.parents[3]
sys.path.insert(0, str(REPO / 'test-support/terminal'))
from pty_journey import PtyJourney  # noqa: E402

EVIDENCE_ROOT = REPO / '.tmp/verify-pi-inline-skills'
HOST = ['node', str(REPO / 'node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js')]
MODEL_PROVIDER = REPO / 'test-support/terminal/model-provider.ts'
THEME_OF = {'codex-ui': 'codex-pi', 'claude-code-ui': 'claude-code', 'antigravity-ui': 'antigravity-pi'}
PACKAGES = {name: REPO / 'extensions' / name for name in ('inline-skills', *THEME_OF)}

# Fixtures are user skills except for the Antigravity menu's project-scoped temp-guide.
SKILLS = {
    'log-analyzer': ('Analyze application logs for anomalies.', 'LOG-ANALYZER-BODY: scan every log line.', False),
    'report-gen': ('Generate a structured report from findings.', 'REPORT-GEN-BODY: write the final report.', False),
    'release-check': ('Manual release checklist.', 'RELEASE-CHECK-BODY: confirm the release gates.', True),
    'temp-guide': ('Temporary guide removed before resume.', 'TEMP-GUIDE-BODY: snapshot survives deletion.', False),
}

ALT_ENTER = b'\x1b\r'
CTRL_O = b'\x0f'
ESC = b'\x1b'
BACKSPACE = b'\x7f'
LEFT = b'\x1b[D'
TAB = b'\t'
ENTER = b'\r'


def doctor_payload(packages):
    host = subprocess.run(
        ['node', '--input-type=module', '-e',
         'import {inspectPiHost} from "./scripts/pi-host.mjs"; console.log(JSON.stringify(inspectPiHost()))'],
        cwd=REPO, capture_output=True, text=True, check=True, timeout=10,
    )
    manifests = {}
    for name in packages:
        package = PACKAGES[name]
        manifest = json.loads((package / 'package.json').read_text())
        resources = manifest['pi']
        if resources.get('extensions') != ['./dist/index.js'] or not (package / 'dist/index.js').is_file():
            raise FileNotFoundError(f'{name} is not built: run pnpm run build')
        theme = THEME_OF.get(name)
        expected_themes = [f'./themes/{theme}.json'] if theme else []
        if resources.get('themes', []) != expected_themes:
            raise ValueError(f'Unexpected themes in {name}: {resources.get("themes")}')
        digests = {file: hashlib.sha256((package / file).read_bytes()).hexdigest() for file in manifest['files']}
        manifests[name] = {'resources': resources, 'filesSha256': digests,
                           'distBytes': (package / 'dist/index.js').stat().st_size,
                           'distMtime': (package / 'dist/index.js').stat().st_mtime}
    return {'host': json.loads(host.stdout), 'packages': manifests, 'pyte': pyte.__file__}


UnderlineChar = namedtuple('UnderlineChar', (*pyte.screens.Char._fields, 'underline_color'), defaults=[None])


class UnderlineScreen(pyte.Screen):
    @property
    def default_char(self):
        return UnderlineChar(*super().default_char)

    def select_graphic_rendition(self, *attrs):
        # Keep standalone SGR 58/59 on the cell so it follows scrolling and redraws.
        # pyte 0.8.2 otherwise treats the RGB channels as unrelated style switches.
        if not isinstance(self.cursor.attrs, UnderlineChar):
            self.cursor.attrs = UnderlineChar(*self.cursor.attrs)
        if attrs[:2] == (58, 2) and len(attrs) == 5:
            self.cursor.attrs = self.cursor.attrs._replace(underline_color=bytes(attrs[2:]).hex())
        elif attrs == (59,):
            self.cursor.attrs = self.cursor.attrs._replace(underline_color=None)
        else:
            super().select_graphic_rendition(*attrs)


class InlineJourney(PtyJourney):
    """PtyJourney relocated under .tmp/verify-pi-inline-skills with multi-package installs."""

    def __init__(self, mode, case_name, packages):
        self.package_names = list(packages)

        def preflight(evidence, label):
            name = f'doctor-{label}.json'
            (evidence / name).write_text(json.dumps(doctor_payload(self.package_names), indent=2))
            return name

        super().__init__(REPO, mode, case_name, preflight)
        old_evidence, old_root = self.evidence, self.root
        EVIDENCE_ROOT.mkdir(parents=True, exist_ok=True)
        self.evidence = EVIDENCE_ROOT / old_evidence.name
        shutil.move(str(old_evidence), str(self.evidence))
        self.root = self.evidence / old_root.name
        self.env = {key: value.replace(str(old_root), str(self.root)) for key, value in self.env.items()}
        self.case_name = case_name
        self.features = []
        self.project_skill = 'temp-guide' if 'antigravity-ui' in self.package_names else None
        settings = dict(quietStartup=True, defaultProjectTrust='always' if self.project_skill else 'never',
                        retry={'enabled': False},
                        cacheWarming='off', doubleEscapeAction='none',
                        compaction={'enabled': False, 'keepRecentTokens': 128})
        (self.root / 'agent/settings.json').write_text(json.dumps(settings))
        subprocess.run(['git', 'init', '--initial-branch', 'inline-proof', str(self.root / 'workspace')],
                       env={**self.env, 'GIT_CONFIG_NOSYSTEM': '1'}, check=True, capture_output=True)
        self.write_skills()
        (self.root / 'plan.json').write_text(json.dumps({'reply': 'AUDIT-DONE'}))
        self.cli = HOST + ['--offline', '--no-context-files', '--no-prompt-templates', '--tools', 'read,bash',
                           '--session-dir', str(self.root / 'sessions'), '--provider', 'faux',
                           '--model', 'faux-1', '-e', str(MODEL_PROVIDER)]
        if not any(name in THEME_OF for name in packages):
            # pyte answers no OSC palette/background queries, so Pi's default `system` theme would fall
            # back to ANSI indices with default backgrounds. Pin the stock truecolor `dark` theme instead.
            self.cli += ['--use-theme', 'dark']

    # ----- fixtures -----
    def skill_path(self, name):
        if name == self.project_skill:
            return self.root / 'workspace/.pi/skills' / name / 'SKILL.md'
        return self.root / 'agent/skills' / name / 'SKILL.md'

    def write_skills(self):
        for name, (description, body, manual) in SKILLS.items():
            path = self.skill_path(name)
            path.parent.mkdir(parents=True, exist_ok=True)
            front = f'---\nname: {name}\ndescription: {description}\n'
            if manual:
                front += 'disable-model-invocation: true\n'
            path.write_text(front + f'---\n\n# {name}\n\n{body}\n')

    def install_packages(self, names):
        preflight = self.preflight(self.evidence, 'install')
        inspected = json.loads((self.evidence / preflight).read_text())['packages']
        installed = []
        for name in names:
            tarball = self.root / f'{name}.tgz'
            pack = subprocess.run(
                ['pnpm', 'pack', '--json', '--out', str(tarball)], cwd=PACKAGES[name],
                env={**self.env, 'pnpm_config_ignore_scripts': 'true', 'pnpm_config_verify_deps_before_run': 'false'},
                capture_output=True, timeout=60,
            )
            (self.evidence / f'pack-{name}.stdout').write_bytes(pack.stdout)
            (self.evidence / f'pack-{name}.stderr').write_bytes(pack.stderr)
            self.check(pack.returncode == 0 and tarball.is_file(), f'pnpm packs the built {name} package')
            target = self.root / f'installed-{name}'
            with tarfile.open(tarball) as archive:
                archive.extractall(target, filter='data')
            package = target / 'package'
            self.check(all(hashlib.sha256((package / file).read_bytes()).hexdigest() == sha
                           for file, sha in inspected[name]['filesSha256'].items()),
                       f'Packed {name} matches all inspected build files')
            args = [*HOST, 'install', str(package)]
            result = subprocess.run(args, cwd=self.root / 'workspace', env=self.env, capture_output=True, timeout=60)
            (self.evidence / f'install-{name}.stdout').write_bytes(result.stdout)
            (self.evidence / f'install-{name}.stderr').write_bytes(result.stderr)
            self.install_records.append({'command': args, 'exitCode': result.returncode, 'doctor': preflight})
            self.check(result.returncode == 0, f'Pi installs the packed {name} package')
            installed.append(package)
        agent = self.root / 'agent'
        recorded = [(agent / entry).resolve() for entry in json.loads((agent / 'settings.json').read_text()).get('packages', [])]
        self.check(recorded == installed, f'settings.json lists exactly {names} in load order')
        return installed

    def extract_copy(self, name, label):
        """Unpack a second independent copy of a packed package (for duplicate-install checks)."""
        tarball = self.root / f'{name}.tgz'
        target = self.root / f'copy-{label}'
        with tarfile.open(tarball) as archive:
            archive.extractall(target, filter='data')
        return target / 'package'

    # ----- observation helpers -----
    def start_antigravity(self):
        # PtyJourney creates the screen and binds its SGR handler at startup.
        with patch.object(pyte, 'Screen', UnderlineScreen):
            self.start()

    def snap(self, label):
        super().snap(label)
        if isinstance(self.screen, UnderlineScreen):
            self.snapshots[label]['underlines'] = [
                [y, x, cell.underline_color] for y, row in self.screen.buffer.items()
                for x, cell in row.items() if cell.underscore
            ]

    def observe(self, feature, condition, description):
        self.assertions.append({'feature': feature, 'assertion': description, 'passed': bool(condition)})
        status = 'PASS' if condition else 'FAIL'
        print(f'{status} [{self.case_name}/{self.mode}] {feature}: {description}', flush=True)
        return bool(condition)

    def rows(self):
        return [line.rstrip() for line in self.screen.display]

    def find_rows(self, pattern):
        return [y for y, line in enumerate(self.screen.display) if re.search(pattern, line)]

    def line_text_cols(self, y):
        """Display text of row y plus the screen column of every character (CJK glyphs span two cells)."""
        text, cols, skip = [], [], False
        row = self.screen.buffer[y]
        for x in range(self.screen.columns):
            if skip:
                skip = False
                continue
            data = row[x].data
            text.append(data)
            cols.extend([x] * len(data))
            skip = bool(data) and wcwidth(data[0]) == 2
        return ''.join(text), cols

    def cells_of(self, text, row_pattern=None, occurrence=-1):
        """Return the pyte cells covering the chosen occurrence of `text` (default: lowest row)."""
        hits = []
        for y in range(self.screen.lines):
            line, cols = self.line_text_cols(y)
            if row_pattern and not re.search(row_pattern, line):
                continue
            start = line.find(text)
            while start != -1:
                hits.append((y, [cols[i] for i in range(start, start + len(text))]))
                start = line.find(text, start + 1)
        if not hits:
            return []
        y, columns = hits[occurrence]
        return [self.screen.buffer[y][col] for col in columns]

    def cell_after(self, text, row_pattern=None, offset=0):
        """Cell `offset` columns after the last character of the lowest occurrence of `text`."""
        for y in reversed(range(self.screen.lines)):
            line, cols = self.line_text_cols(y)
            if row_pattern and not re.search(row_pattern, line):
                continue
            start = line.rfind(text)
            if start != -1:
                column = cols[start + len(text) - 1] + 1 + offset
                return self.screen.buffer[y][min(column, self.screen.columns - 1)]
        return None

    def cell_before(self, text, row_pattern=None):
        for y in reversed(range(self.screen.lines)):
            line, cols = self.line_text_cols(y)
            if row_pattern and not re.search(row_pattern, line):
                continue
            start = line.rfind(text)
            if start > 0:
                return self.screen.buffer[y][cols[start] - 1]
        return None

    def fg_of(self, text, row_pattern=None, occurrence=-1):
        return {cell.fg for cell in self.cells_of(text, row_pattern, occurrence) if cell.data.strip()}

    def bg_of(self, text, row_pattern=None, occurrence=-1):
        return {cell.bg for cell in self.cells_of(text, row_pattern, occurrence)}

    def requests(self):
        return [event['data'] for event in self.records() if event['type'] == 'request']

    def last_user_text(self, messages=None):
        messages = messages if messages is not None else self.requests()[-1]
        for message in reversed(messages):
            if message['role'] == 'user':
                content = message['content']
                if isinstance(content, str):
                    return content
                return '\n'.join(part.get('text', '') for part in content if part.get('type') == 'text')
        return ''

    def user_texts(self, messages):
        out = []
        for message in messages:
            if message['role'] != 'user':
                continue
            content = message['content']
            out.append(content if isinstance(content, str) else
                       '\n'.join(part.get('text', '') for part in content if part.get('type') == 'text'))
        return out

    def session_entries(self):
        entries = []
        for path in sorted((self.root / 'sessions').rglob('*.jsonl')):
            for row in path.read_text().splitlines():
                if row.strip():
                    entries.append({**json.loads(row), '_file': path.name})
        return entries

    def activations(self):
        return [entry['data'] for entry in self.session_entries()
                if entry.get('type') == 'custom' and entry.get('customType') == 'inline-skills/activation']

    def type_text(self, text, label=None, per_char=False):
        data = text.encode()
        if per_char:
            for ch in text:
                self.keys(ch.encode(), label or f'type {ch!r}')
                self.settle(.06)
        else:
            self.keys(data, label or f'type {text!r}')
        self.settle()

    def paste(self, text, label):
        self.keys(b'\x1b[200~' + text.encode() + b'\x1b[201~', label)
        self.settle()

    def clear_editor(self):
        if self.has_pending_menu():
            self.keys(ESC, 'dismiss the open menu')
            self.settle(.2)
        # Ctrl+E then Ctrl+U clears a line; Backspace joins the previous line of a multi-line draft.
        for _ in range(6):
            self.keys(b'\x05\x15', 'clear line')
            self.keys(BACKSPACE, 'join previous line')
        self.settle()

    def submit_and_settle(self, text, plan=None, label=None, paste=False):
        (self.root / 'plan.json').write_text(json.dumps(plan or {'reply': 'AUDIT-DONE'}))
        before_records = len(self.records())
        before_requests = len(self.requests())
        if paste:
            self.paste(text, label or f'paste {text!r}')
        else:
            self.keys(text.encode(), label or f'type {text!r}')
        self.settle(.6)
        if self.has_pending_menu():
            self.keys(ESC, 'close autocomplete before submitting')
            self.settle(.3)
        self.keys(ENTER, 'Enter submits')
        self.wait(lambda: any(e['type'] == 'agent_settled' for e in self.records()[before_records:]),
                  f'{label or text} settled')
        self.settle(.6)
        self.snap(f'after {label or text}')
        return self.requests()[before_requests:]

    def menu_visible(self, item):
        """Autocomplete rows render the item label next to its `[user]` scope tag."""
        return any(item in row and '[user]' in row for row in self.rows())

    def has_pending_menu(self):
        if 'antigravity-ui' in self.package_names:
            return bool(self.find_rows(r'^   \d+ / \d+\b'))
        return any('[user]' in row for row in self.rows())

    def editor_line(self, marker):
        """Lowest non-menu row containing `marker` (the composer sits below the transcript)."""
        for row in reversed(self.rows()):
            if marker in row and '[user]' not in row:
                return row
        return ''

    def wait_quiet(self, predicate, label, seconds=6):
        try:
            self.wait(predicate, label, seconds)
            return True
        except AssertionError:
            return False

    def expected_block(self, name):
        path = self.skill_path(name)
        body = SKILLS[name][1]
        return (f'<skill name="{name}" location="{path}">\nReferences are relative to {path.parent}.\n\n'
                f'# {name}\n\n{body}\n</skill>')

    def expected_injection(self, names, text):
        return ''.join(self.expected_block(name) + '\n\n' for name in names) + text
