#!/usr/bin/env python3
"""Verify Pi File Opener in an isolated PTY with real packages and a fail-closed launcher spy."""

import argparse
import base64
from collections import namedtuple
from copy import deepcopy
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tarfile
import tempfile
import traceback
from unittest.mock import patch
from urllib.parse import quote

import pyte
from wcwidth import wcswidth

BASE = Path(__file__).resolve().parent
REPO = BASE.parents[3]
sys.dont_write_bytecode = True
sys.path.insert(0, str(REPO / 'test-support/terminal'))
from live_event_records import read_records
from pty_journey import PtyJourney

EVIDENCE = REPO / '.scratch/file-opener/work/verifier'
SPY = BASE / 'launcher-spy.mjs'
NODE = ['node', '--no-addons', '--import', SPY.as_uri()]
OPENER = 'file-opener'
THEMES = {'codex-ui': ('codex-pi', '•'), 'claude-code-ui': ('claude-code', '●'),
          'antigravity-ui': ('antigravity-pi', '✦')}
CASES = {name: (OPENER,) for name in ['stock', 'references', 'editors', 'boundaries', 'picker',
                                       'nocolor', 'disabled', 'urls', 'lifecycle', 'home', 'cli-only', 'invalid',
                                       'switching', 'stream', 'history', 'wrap', 'cwd']}
CASES['duplicate'] = (OPENER, OPENER)
for theme in THEMES:
    prefix = theme.split('-')[0]
    CASES[f'{prefix}-theme-first'] = (theme, OPENER)
    CASES[f'{prefix}-opener-first'] = (OPENER, theme)
UP, DOWN, ENTER, ESC = b'\x1b[A', b'\x1b[B', b'\r', b'\x1b'
LAUNCHER = 'open' if sys.platform == 'darwin' else 'xdg-open'
OPAQUE = re.compile(r'pi-file-opener://[0-9a-f]+/\d+/\d+')
OSC8 = re.compile(r'\x1b\]8;[^;\x07\x1b]*;([^\x07\x1b]*)(?:\x07|\x1b\\)')
OSC52 = re.compile(rb'\x1b\]52;[^;]*;([A-Za-z0-9+/=]+)(?:\x07|\x1b\\)')


def digest(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def doctor(packages):
    cmd = ['node', '--input-type=module', '-e',
           'import {inspectPiHost} from "./scripts/pi-host.mjs"; console.log(JSON.stringify(inspectPiHost()))']
    host = json.loads(subprocess.check_output(cmd, cwd=REPO, timeout=10))
    registry = {p['name']: p['theme'] for p in json.loads((REPO / 'config/plugins.json').read_text())}
    plugins = {}
    for name in dict.fromkeys(packages):
        folder = REPO / 'extensions' / name
        package = json.loads((folder / 'package.json').read_text())
        manifest = package['pi']
        theme = THEMES[name][0] if name in THEMES else None
        expected = [f'./themes/{theme}.json'] if theme else []
        if (registry[name] != theme or manifest.get('extensions') != ['./dist/index.js']
                or manifest.get('themes', []) != expected):
            raise ValueError(f'Unexpected Pi resources for {name}: {manifest}')
        plugins[name] = {f'./{file}': digest(folder / file) for file in package['files']}
        if not set(manifest['extensions'] + expected).issubset(plugins[name]):
            raise ValueError(f'Missing Pi resources in published files for {name}')
    probe = """
    import cp, {spawn} from 'node:child_process';
    spawn('/nonexistent/open', ['one'], {shell:false});
    cp.spawn('/nonexistent/xdg-open', ['two']);
    spawn('/nonexistent/editor', ['three']);
    """
    rows = subprocess.check_output([*NODE, '--input-type=module', '-e', probe],
                                   env={'PATH': os.environ['PATH'], 'FILE_OPENER_SPY': '-'}, timeout=10)
    records = [json.loads(line) for line in rows.splitlines()]
    if (records[0]['type'] != 'ready' or [r['args'] for r in records[1:]] != [['one'], ['two'], ['three']]
            or records[1]['shell'] is not False):
        raise RuntimeError('Launcher spy self-test failed')
    return {'host': host, 'plugins': plugins, 'spy': digest(SPY), 'probe': 'passed'}


# Keep OSC 8 metadata on the same pyte cells as SGR attributes, including through scrolls.
Cell = namedtuple('Cell', (*pyte.screens.Char._fields, 'url'), defaults=[''])


class LinkScreen(pyte.Screen):
    url = ''
    primary = None

    # Pi restores the saved main screen via DEC 1049 without repainting unchanged rows.
    def set_mode(self, *modes, **kwargs):
        if kwargs.get('private') and 1049 in modes and self.primary is None:
            self.primary = deepcopy((self.buffer, self.cursor))
            self.reset()
        super().set_mode(*modes, **kwargs)

    def reset_mode(self, *modes, **kwargs):
        if kwargs.get('private') and 1049 in modes and self.primary is not None:
            self.buffer, self.cursor = self.primary
            self.primary = None
        super().reset_mode(*modes, **kwargs)

    def draw(self, data):
        attrs = self.cursor.attrs
        self.cursor.attrs = Cell(*attrs, self.url)
        try:
            super().draw(data)
        finally:
            self.cursor.attrs = attrs


class LinkStream(pyte.Stream):
    pending = ''

    def feed(self, data):
        data = self.pending + data
        self.pending = ''
        # An OSC can split anywhere, including between ESC and the ST backslash.
        start = data.rfind('\x1b]8;')
        if start >= 0 and not OSC8.match(data, start):
            self.pending, data = data[start:], data[:start]
        elif data.endswith(('\x1b', '\x1b]', '\x1b]8')):
            data, self.pending = data[:data.rfind('\x1b')], data[data.rfind('\x1b'):]
        offset = 0
        for match in OSC8.finditer(data):
            super().feed(data[offset:match.start()])
            self.listener.url = match[1]
            offset = match.end()
        super().feed(data[offset:])


def url(cell):
    return getattr(cell, 'url', '')


def mouse(x, y, button=0, release=False):
    return f'\x1b[<{button};{x + 1};{y + 1}{"m" if release else "M"}'.encode()


def session_messages(folder):
    return [obj['message'] for path in folder.rglob('*.jsonl')
            for line in path.read_text().splitlines() if (obj := json.loads(line)).get('type') == 'message']


def replies(messages):
    return [part['text'] for msg in messages if msg['role'] == 'assistant'
            for part in msg['content'] if part['type'] == 'text']


class Journey(PtyJourney):
    def __init__(self, run, case, mode):
        self.case = case
        self.packages = CASES[case]
        self.health = doctor(self.packages)

        def preflight(evidence, label):
            current = doctor(self.packages)
            if current != self.health:
                raise RuntimeError('Build or spy changed during the journey')
            name = f'doctor-{label}.json'
            (evidence / name).write_text(json.dumps(current, indent=2))
            return name

        super().__init__(run, mode, case, preflight)
        self.work = self.root / 'workspace'
        self.agent = self.root / 'agent'
        self.config = self.agent / 'file-opener.json'
        self.spy = self.evidence / 'launches.jsonl'
        self.env.update(FILE_OPENER_SPY=str(self.spy), PI_CLIPBOARD_OSC52='1',
                        PI_HYPERLINKS='0' if case == 'disabled' else '1')
        if case == 'nocolor':
            self.env['NO_COLOR'] = '1'
        self.theme, self.prefix = next((THEMES[n] for n in self.packages if n in THEMES), ('dark', ''))
        self.host = [*NODE, self.health['host']['cli']]
        self.cli = [*self.host, '--offline', '--no-context-files', '--no-prompt-templates',
                    '--session-dir', str(self.root / 'sessions'), '--tools', 'read,write',
                    '--provider', 'faux', '--model', 'faux-1', '-e', str(REPO / 'test-support/terminal/model-provider.ts')]
        self.expected = []

    def install(self, packages):
        preflight = self.preflight(self.evidence, 'install')

        def step(cmd, cwd, label):
            result = subprocess.run(cmd, cwd=cwd, env={**self.env, 'pnpm_config_offline': 'true',
                                    'pnpm_config_ignore_scripts': 'true', 'pnpm_config_verify_deps_before_run': 'false'},
                                    timeout=45, capture_output=True)
            for channel in ('stdout', 'stderr'):
                (self.evidence / f'{label}.{channel}').write_bytes(getattr(result, channel))
            self.install_records.append({'command': cmd, 'exitCode': result.returncode, 'doctor': preflight})
            self.check(result.returncode == 0, f'{label} exits normally')

        expected = []
        for i, name in enumerate(packages):
            tgz = self.root / f'{name}.tgz'
            if not tgz.exists():
                step(['pnpm', 'pack', '--json', '--out', str(tgz)], REPO / 'extensions' / name, f'pack-{name}')
            target = self.root / f'installed-{i}'
            with tarfile.open(tgz) as archive:
                archive.extractall(target, filter='data')
            package = target / 'package'
            self.check(all(digest(package / p) == sha for p, sha in self.health['plugins'][name].items()),
                       f'Packed {name} matches the inspected build')
            step([*self.host, 'install', str(package)], self.work, f'install-{i}-{name}')
            expected.append(package)
        settings = json.loads((self.agent / 'settings.json').read_text())
        self.check([(self.agent / p).resolve() for p in settings.get('packages', [])] == expected
                   and settings['theme'] == self.theme, 'Pi records the exact install order and preserves the theme')

    def prepare(self):
        self.save_settings({'quietStartup': True, 'theme': self.theme, 'cacheWarming': 'off',
                            'defaultProjectTrust': 'always', 'retry': {'enabled': False}, 'fullscreenCopyOnSelect': True,
                            'compaction': {'enabled': False}, 'markdown': {'showLinkUrls': self.case == 'urls'}})
        self.put('src/main.ts', ''.join(f'// source line {i}\n' for i in range(1, 106)))
        self.put('README.md', 'Local documentation\n')
        self.put('user-only.md')
        self.put('thinking-only.md')
        (self.root / 'plan.json').write_text(json.dumps({'reply': 'UNEXPECTED REQUEST'}))
        self.install(self.packages)

    def put(self, name, data='Fixture text\n'):
        path = self.work / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(data.encode() if isinstance(data, str) else data)
        return path

    def start(self, extra=None, *, control=False):
        count = len(self.records())
        with patch.object(pyte, 'Screen', LinkScreen), patch.object(pyte, 'Stream', LinkStream):
            super().start(extra)
        events = self.records()[count:]
        self.check(any(r['type'] == 'ready' and r['pid'] == self.pid for r in read_records(self.spy)),
                   'The PTY process preloaded the launcher spy')
        commands = next(e['data'] for e in events if e['type'] == 'commands')
        themes = next(e['data'] for e in events if e['type'] == 'themes')
        self.check(sum(c['name'] == 'open' for c in commands) == int(not control),
                   'Exactly one /open command with the plugin, zero without')
        self.check([t['name'] for t in themes if t['name'] not in {'dark', 'light'}] == ([self.theme] if self.prefix else []),
                   'Only the selected theme is loaded')
        self.check('faux-1' in self.view(), 'The interactive model footer is ready')
        self.launches()

    def snap(self, label):
        super().snap(label)
        frame = self.snapshots[label]
        frame['links'] = [[y, x, url(c)] for y, row in self.screen.buffer.items() for x, c in row.items() if url(c)]
        frame['underlines'] = [[y, x] for y, row in self.screen.buffer.items() for x, c in row.items() if c.underscore]

    def launches(self, *, final=False):
        rows = read_records(self.spy, final=final)
        calls = [(Path(r['exe']).name, r['args']) for r in rows if r['type'] == 'spawn'
                 and not (r['exe'] == 'pbcopy' and not r['args'])]
        self.check(calls == self.expected, f'Exact ordered launcher calls ({len(calls)})' if calls == self.expected
                   else f'Expected {self.expected}, got {calls}')
        self.check(not any(r['type'] == 'blocked' for r in rows), 'No blocked subprocess or network operation')
        self.check(all(r.get('shell') is False and r.get('detached') is True for r in rows
                       if r['type'] == 'spawn' and r['args'] and not r['args'][0].startswith('https://')),
                   'Every plugin launch is detached and shell-free')

    def uri(self, name, editor='system', suffix=''):
        path = quote(str((self.work / name).resolve()), safe="/!$&'()*+,;=:@")
        return f'file://{path}' if editor == 'system' else f'{editor}://file{path}{suffix}'

    def span(self, text, *, row_hint=''):
        lines = self.screen.display
        for y in reversed(range(self.screen.lines)):
            line = lines[y]
            if row_hint in line and (start := line.find(text)) >= 0:
                return wcswidth(line[:start]), y, wcswidth(text)
        raise AssertionError(f'No visible text {text!r} on row containing {row_hint!r}\n{self.view()}')

    def link(self, text, target, *, row_hint='', external=False):
        x, y, width = self.span(text, row_hint=row_hint)
        row = self.screen.buffer[y]
        values = {url(row[i]) for i in range(x, x + width)}
        actual = next(iter(values)) if len(values) == 1 else None
        private = self.mode == 'fullscreen' and target and not external
        self.check(bool(OPAQUE.fullmatch(actual or '')) if private else actual == target,
                   f'{text!r} covers the expected cells: {target!r}, got {values}')
        self.check(not url(row[x - 1]) and not url(row[x + width]), f'No link spills outside {text!r}')
        return actual

    def click(self, text, expected, *, offset=0, row_hint=''):
        x, y, _ = self.span(text, row_hint=row_hint)
        self.keys(mouse(x + offset, y) + mouse(x + offset, y, release=True), f'click {text} {offset:+}')
        self.after_action(expected)

    def after_action(self, expected):
        if expected:
            self.expected.append((LAUNCHER, [expected]) if isinstance(expected, str) else expected)
        self.settle(.68)
        self.snap(f'after action {len(self.actions)}')
        self.launches()

    def picker(self, entries):
        self.command('/open')
        self.wait(lambda: 'Open file' in self.view(), f'picker {len(self.actions)}', 5)
        self.settle(.15)
        self.snap(f'choices {len(self.actions)}')
        labels = re.findall(r'\b(\d{2,})  (.+?)  ·  ([\w-]+)', self.view())
        expected = [(f'{i:02}', path, editor) for i, (path, editor) in enumerate(entries, 1)]
        self.check(labels == expected, f'Picker entries in order: expected {expected}, got {labels}')
        self.check('→ 01  ' in self.view(), 'The first choice has initial focus')
        self.launches()

    def select(self, expected, keys=b''):
        if keys:
            self.keys(keys, 'navigate picker')
            self.settle(.15)
            self.snap(f'focus {len(self.actions)}')
        self.keys(ENTER if expected else ESC, 'confirm' if expected else 'cancel')
        self.after_action(expected)
        self.check('Open file' not in self.view(), 'Picker closes')

    def messages(self):
        return session_messages(self.root / 'sessions')

    def request(self, label, plan):
        result = super().request(label, plan)
        crash = self.agent / 'crashes.json'
        if crash.exists():
            raise AssertionError(f"Host crash after {label}: {json.loads(crash.read_text())[-1]['message']}")
        self.check(self.status is None, f'Pi survives {label}')
        self.launches()
        return result

    def requests(self):
        return [r['data'] for r in self.records() if r['type'] == 'request']

    def notice(self, command, text):
        self.command(command)
        self.settle(.45)
        self.snap(f'{command} {len(self.actions)}')
        self.check(text in self.view(), f'{command} shows {text!r}')
        self.launches()

    def reload_editor(self, editor, **settings):
        self.config.write_text(json.dumps({'version': 1, 'defaultEditor': editor, **settings}))
        self.notice('/open reload', f'defaultEditor={editor}')

    def unchanged(self, before):
        self.check(before == (self.requests(), self.messages()), 'No model request or conversation message added')

    def emitted_links(self, offset):
        return {u for u in OSC8.findall(self.raw[offset:].decode(errors='replace')) if u}

    def no_links(self, offset):
        emitted = self.emitted_links(offset)
        self.check(not emitted, f'No transient or final OSC 8 targets: {emitted}')

    def copy(self, reply, gesture=None):
        before = len(self.raw)
        if gesture:
            self.keys(gesture, f'select {reply}')
        else:
            self.command('/copy')
        self.wait(lambda: OSC52.search(self.raw[before:]), f'copied {len(self.actions)}', 5)
        self.settle(.65)
        copied = [base64.b64decode(b).decode() for b in OSC52.findall(self.raw[before:])]
        self.check(copied == [reply], f'Exact OSC 52 content: {copied!r}')
        self.launches()


def cwd(j):
    j.start()
    j.request('record session', {'reply': 'ORIGINAL README.md'})
    j.stop()
    session, = (j.root / 'sessions').rglob('*.jsonl')
    other = j.put('nested/README.md', 'Different working directory\n').parent
    j.put('nested/nested-only.md')
    j.cli = ['/usr/bin/env', '-C', str(other), *j.cli]
    j.start(['--session', str(session)])
    target = j.uri('README.md')
    j.link('README.md', target, row_hint='ORIGINAL')
    j.request('resolve again', {'reply': 'RESUMED README.md nested-only.md'})
    j.link('README.md', target, row_hint='RESUMED')
    j.link('nested-only.md', '')
    if j.mode == 'fullscreen':
        j.click('README.md', target, row_hint='RESUMED')
    j.picker([('README.md', 'system')])
    j.select(target)
    j.stop()


def wrap(j):
    name = 'docs/' + 'section-' * 9 + 'note.md'
    j.put(name)
    j.config.write_text(json.dumps({'version': 1, 'defaultEditor': 'cursor'}))
    j.start()
    j.request('wrap', {'reply': f'Prefix {name}:42:8 suffix'})
    target = j.uri(name, 'cursor', ':42:8')
    j.link(name + ':42:8', target)
    j.resize(48)
    j.snap('wrapped reference')
    cells = [(x, y, cell) for y in range(j.screen.lines) for x in range(j.screen.columns)
             if url(cell := j.screen.buffer[y][x])]
    j.check(''.join(c.data for _, _, c in cells) == name + ':42:8', 'Only the entire wrapped path is linked')
    urls = {url(c) for _, _, c in cells}
    j.check(len(urls) == 1 and (urls == {target} if j.mode == 'regular' else OPAQUE.fullmatch(next(iter(urls)))),
            'All fragments share a single link')
    j.check(cells[0][1] != cells[-1][1], 'The reference crosses a line boundary')
    if j.mode == 'fullscreen':
        for x, y, _ in (cells[0], cells[-1]):
            j.keys(mouse(x, y) + mouse(x, y, release=True), 'click a wrapped endpoint')
            j.after_action(target)
    j.stop()


def history(j):
    j.start()
    for i in range(8):
        j.request(f'history {i}', {'reply': f'SOURCE src/main.ts:{i + 1}\n\nNOTES README.md'})
    files = [f'item-{i:02}.md' for i in range(1, 16)]
    for name in files:
        j.put(name)
    blocks = [{'type': 'text', 'text': ' '.join(part)} for part in (files[:8], files[8:])]
    j.request('many choices', {'reply': blocks})
    j.check(replies(j.messages())[-2:] == [b['text'] for b in blocks], 'Two text blocks are persisted')
    j.stop()
    j.start(['--continue'])
    j.settle(.5)
    j.snap('restored history')
    clears = j.raw.count(b'\x1b[3J')
    j.check(clears <= 2, f'History restore avoids one CSI 3J per reply ({clears} clears for nine replies)')
    j.link(files[-1], j.uri(files[-1]))
    j.command('/open')
    j.wait(lambda: '→ 01  item-01.md' in j.view(), 'first visible choice', 5)
    j.keys(DOWN * 14, 'scroll to last choice')
    j.wait(lambda: '→ 15  item-15.md' in j.view(), 'last visible choice', 5)
    j.select(j.uri(files[-1]))
    j.stop()


def switching(j):
    j.config.write_text(json.dumps({'version': 1, 'defaultEditor': 'cursor'}))
    j.start()
    j.request('change settings', {'reply': 'SWITCH src/main.ts:42'})
    target = j.uri('src/main.ts', 'cursor', ':42')
    j.link('src/main.ts:42', target)
    j.command('/settings')
    j.wait(lambda: 'Type to search' in j.view(), 'settings for theme', 5)
    j.keys(b'Theme', 'filter by theme')
    j.settle(.2)
    j.keys(ENTER, 'open themes')
    j.wait(lambda: 'Select a theme' in j.view(), 'theme menu', 5)
    for _ in range(5):
        if re.search(r'→\s+light\s*$', j.view(), re.MULTILINE):
            break
        j.keys(DOWN, 'next theme')
        j.settle(.15)
    j.check(re.search(r'→\s+light\s*$', j.view(), re.MULTILINE), 'Light theme highlighted')
    j.keys(ENTER, 'select light')
    j.settle(.4)
    j.keys(ESC, 'close settings')
    j.settle(.4)
    j.check(json.loads((j.agent / 'settings.json').read_text())['theme'] == 'light', 'Light theme saved')
    j.link('src/main.ts:42', target)
    original = j.mode
    for mode in ['fullscreen' if original == 'regular' else 'regular', original]:
        j.command('/settings')
        j.wait(lambda: 'Type to search' in j.view(), f'settings for {mode}', 5)
        j.keys(b'TUI mode', 'find TUI mode')
        j.settle(.25)
        j.keys(ENTER, f'toggle to {mode}')
        j.settle(.5)
        j.keys(ESC, 'close settings')
        j.settle(.45)
        j.mode = mode
        j.notice('/open status', f'mode={mode}')
        j.link('src/main.ts:42', target)
        if mode == 'fullscreen':
            j.click('src/main.ts:42', target)
            x, y, _ = j.span('src/main.ts:42')
            j.keys(mouse(x, y) + mouse(x, y, release=True), 'click before reloading opener')
        j.reload_editor('vscode')
        j.settle(.4)
        j.launches()
        j.link('src/main.ts:42', j.uri('src/main.ts', 'vscode', ':42'))
        j.reload_editor('cursor')
    j.stop()


def stream(j):
    j.config.write_text(json.dumps({'version': 1, 'defaultEditor': 'cursor'}))
    j.start()
    reply = ('[EARLY](src/main.ts:42) src/main.ts:42:8 [DIR](src) ' + 'streaming text ' * 260 +
             ' ENDPOINT [HASH](src/main.ts#L42) [RANGE](src/main.ts:42-56) [LAST](src/main.ts:99)')
    (j.root / 'plan.json').write_text(json.dumps({'reply': reply}))
    before = len(j.records())
    offset = len(j.raw)
    j.command('stream references')
    j.wait(lambda: 'streaming text' in j.view() and 'ENDPOINT' not in j.view(), 'partial reply', 5)
    j.check(not any(e['type'] == 'agent_settled' for e in j.records()[before:]), 'The reply is still streaming')
    j.no_links(offset)
    j.wait(lambda: any(e['type'] == 'agent_settled' for e in j.records()[before:]), 'stream settled', 10)
    j.settle(.55)
    j.snap('final reply')
    j.launches()
    for label, location in [('EARLY', ':42'), ('src/main.ts:42:8', ':42:8'), ('HASH', ':42'),
                            ('RANGE', ':42'), ('LAST', ':99')]:
        target = j.uri('src/main.ts', 'cursor', location)
        j.link(label, target)
        if j.mode == 'fullscreen':
            j.click(label, target)
    j.link('DIR', '')
    j.picker([(f'src/main.ts{place}', 'cursor') for place in [':42', ':42:8', ':42-56', ':99']])
    j.select(j.uri('src/main.ts', 'cursor', ':42'), DOWN * 2)
    j.stop()


def home(j):
    j.start()
    j.put('../home/Personal.md')
    j.put('../home/Inline.md')
    j.put('../home/Label.md')
    j.request('home', {'reply': 'HOME ~/Personal.md INLINE `~/Inline.md` [LABEL](~/Label.md)'})
    targets = ['Personal.md', 'Inline.md', 'Label.md']
    j.picker([(f'~/{name}', 'system') for name in targets])
    j.select(j.uri('../home/Personal.md'))
    for label, name in zip(['~/Personal.md', '~/Inline.md', 'LABEL'], targets):
        target = j.uri('../home/' + name)
        j.link(label, target)
        if j.mode == 'fullscreen':
            j.click(label, target)
    j.stop()


def cli_only(j):
    j.config.write_text(json.dumps({'version': 1, 'associations': {'.ts': 'sublime'}}))
    j.start()
    j.request('mixed openers', {'reply': 'README.md src/main.ts:42'})
    j.link('README.md', j.uri('README.md'))
    target = ('subl', [str(j.work / 'src/main.ts') + ':42'])
    j.link('src/main.ts:42', target if j.mode == 'fullscreen' else '')
    if j.mode == 'fullscreen':
        j.click('src/main.ts:42', target)
    j.picker([('README.md', 'system'), ('src/main.ts:42', 'sublime')])
    j.select(target, DOWN)
    j.stop()


def invalid(j):
    j.config.write_text('{invalid')
    j.start()
    j.check('file-opener config error' in j.view(), 'Invalid startup configuration is visible')
    offset = len(j.raw)
    j.request('invalid config', {'reply': 'README.md [LABEL](src/main.ts)'})
    j.no_links(offset)
    j.notice('/open', 'file-opener config is invalid')
    j.reload_editor('zed')
    j.link('LABEL', j.uri('src/main.ts', 'zed'))
    j.picker([('README.md', 'zed'), ('src/main.ts', 'zed')])
    j.select(j.uri('README.md', 'zed'))
    j.stop()


def lifecycle(j):
    j.start()
    j.request('first missing', {'reply': 'MISSING created.md'})
    j.link('created.md', '')
    tool = {'name': 'write', 'arguments': {'path': 'created.md', 'content': 'Created\n'}}
    j.request('write document', {'calls': [tool], 'reply': 'PRESENT created.md'})
    j.check((j.work / 'created.md').read_text() == 'Created\n', 'Real write creates the target')
    j.link('created.md', j.uri('created.md'), row_hint='PRESENT')
    j.reload()
    j.link('created.md', j.uri('created.md'), row_hint='PRESENT')
    j.request('before switch', {'reply': 'OLD src/main.ts:42'})
    j.link('src/main.ts:42', j.uri('src/main.ts'))
    if j.mode == 'fullscreen':
        x, y, _ = j.span('src/main.ts:42')
        j.keys(mouse(x, y) + mouse(x, y, release=True), 'click just before new session')
    before = len(j.records())
    j.command('/new')
    j.wait(lambda: any(e['type'] == 'session_start' and e['data']['reason'] == 'new'
                       for e in j.records()[before:]), 'new session', 8)
    j.settle(.7)
    j.check('OLD src/main.ts' not in j.view(), 'The previous transcript disappears')
    j.notice('/open', 'No assistant reply in the current session.')
    j.command('/resume')
    j.wait(lambda: 'Resume Session' in j.view() and 'first missing' in j.view(), 'resume selector', 6)
    j.keys(ENTER, 'restore the original session')
    j.wait(lambda: 'OLD src/main.ts' in j.view(), 'restored', 8)
    j.settle(.6)
    target = j.uri('src/main.ts')
    j.link('src/main.ts:42', target)
    j.picker([('src/main.ts:42', 'system')])
    j.select(target)
    j.stop()
    j.start(['--continue'])
    j.link('src/main.ts:42', target)
    if j.mode == 'fullscreen':
        j.click('src/main.ts:42', target)
    j.command('/tree')
    j.settle(.45)
    j.snap('tree selector')
    j.keys(UP + ENTER, 'go back one tree entry')
    j.settle(.5)
    if 'Summarize branch?' in j.view():
        j.keys(ENTER, 'no summary')
        j.settle(.5)
    j.check(any(e['type'] == 'session_tree' for e in j.records()), 'The active branch changed')
    j.keys(b'\x15', 'clear the tree prefill')
    j.picker([('created.md', 'system')])
    j.select(None)
    before = len(j.records())
    j.command('/fork')
    j.settle(.45)
    j.snap('fork selector')
    j.keys(ENTER, 'fork the selected message')
    j.wait(lambda: any(e['type'] == 'session_start' and e['data']['reason'] == 'fork'
                       for e in j.records()[before:]), 'forked', 7)
    j.settle(.4)
    j.request('fork followup', {'reply': 'NEW README.md'})
    j.picker([('README.md', 'system')])
    j.select(j.uri('README.md'))
    j.stop()


def inline_filename(j, editor, name, separator):
    left, right = name.split(separator)
    paths = [j.put(path, path + '\n') for path in [name, left, right]]
    initial = [digest(p) for p in paths]
    reply = f'INLINE `{name}`'
    # A redraw can repeat links from the preceding reply.
    previous = j.emitted_links(0)
    offset = len(j.raw)
    j.request(f'inline filename with {separator!r}', {'reply': reply})
    before = (j.requests(), j.messages())
    j.check(replies(before[1])[-1] == reply, 'The inline filename is saved verbatim')
    target = j.uri(name, editor)
    j.link(name, target)
    if j.mode == 'fullscreen':
        for column in (0, name.index(separator), len(name) - 1):
            j.click(name, target, offset=column)
    j.picker([(name, editor)])
    j.select(target)
    if j.mode == 'regular':
        emitted = j.emitted_links(offset) - previous
        j.check(emitted == {target}, f'Only the intact filename adds an OSC 8 target, got {emitted}')
    j.unchanged(before)
    j.check([digest(p) for p in paths] == initial, 'The target and both decoys are unchanged')


def inline_list(j):
    names = ['My Project/note.md', 'go notes.md', '-draft.md']
    for name in names:
        j.put(name)
    # The operator must still be rejected even when the entire string exists on disk.
    operator = 'src/main.ts && README.md'
    j.put(operator)
    blocked = ['pnpm test src/main.ts', operator]
    reply = ', '.join(f'`{name}`' for name in names + blocked)
    j.request('separate inline spans', {'reply': reply})
    before = (j.requests(), j.messages())
    for name in blocked:
        j.link(name, '')
        if j.mode == 'fullscreen':
            j.click(name, None, offset=name.index('src/main.ts'))
    entries = [(name, 'cursor') for name in names]
    for i, name in enumerate(names):
        target = j.uri(name, 'cursor')
        j.link(name, target)
        if j.mode == 'fullscreen':
            j.click(name, target)
        j.picker(entries)
        j.select(target, DOWN * i)
    j.unchanged(before)


def references(j):
    outside = j.put('../outside.md').resolve()
    route = 'app/(auth)/[id]/page.tsx'
    for item in ['docs/架构设计.md', 'docs/My File.md', 'table.md', 'nested/README.md', 'nested/only.md',
                 route, 'fenced.md', 'indented.md', 'output-only.md', 'other.md', 'src/a.ts', 'src/b.ts']:
        j.put(item)
    j.put('read-only.md', 'output-only.md')
    j.config.write_text(json.dumps({'version': 1, 'defaultEditor': 'cursor'}))
    j.start()
    inline_filename(j, 'cursor', 'docs/notes.md draft.md', ' ')
    inline_filename(j, 'cursor', 'special/notes.md,appendix.md', ',')
    inline_list(j)
    j.resize(320)
    j.request('contexts', {'reply': f'ABS {outside}\n\nPARENT ../outside.md\n\n'
               'DOT ./src/main.ts:42:8 BARE README.md only.md\n\n'
               '[TARGET](docs/My%20File.md#L8) [WEB](https://pi.dev/README.md)\n\nsrc/a.ts, src/b.ts'})
    for text, path, suffix in [(str(outside), outside, ''),
                               ('../outside.md', outside, ''), ('./src/main.ts:42:8', 'src/main.ts', ':42:8'),
                               ('README.md', 'README.md', ''), ('TARGET', 'docs/My File.md', ':8'),
                               ('src/a.ts', 'src/a.ts', ''), ('src/b.ts', 'src/b.ts', '')]:
        target = j.uri(path, 'cursor', suffix)
        j.link(text, target)
        if j.mode == 'fullscreen':
            j.click(text, target)
    j.link('WEB', 'https://pi.dev/README.md', external=True)
    j.link('only.md', '')
    j.picker([(p, 'cursor') for p in [str(outside), 'src/main.ts:42:8', 'README.md',
                                     'docs/My File.md:8', 'src/a.ts', 'src/b.ts']])
    j.select(j.uri(outside, 'cursor'))
    j.resize(140)
    reply = ('请看src/main.ts:42这个文件，见（app/(auth)/[id]/page.tsx），再看 docs/架构设计.md。\n\n'
             '- `docs/My File.md`\n- [README.md](other.md)\n\n| File | Note |\n|---|---|\n| `table.md` | ok |\n\n'
             '```\nfenced.md\n```\n\n    indented.md')
    result = j.request('read an example', {'calls': [{'name': 'read', 'arguments': {'path': 'read-only.md'}}],
                                           'reply': reply})
    j.check(result and not result[-1]['isError'], 'The real read tool returns the fixture')
    entries = ['src/main.ts:42', route, 'docs/架构设计.md', 'docs/My File.md', 'other.md', 'table.md']
    for name in entries:
        target = j.uri('src/main.ts', 'cursor', ':42') if name == entries[0] else j.uri(name, 'cursor')
        label = 'README.md' if name == 'other.md' else name
        j.link(label, target)
        if j.mode == 'fullscreen':
            j.click(label, target)
    # Stock Pi links the read argument itself via file://, even in fullscreen.
    j.keys(b'\x0f', 'expand the read tool result')
    j.settle(.4)
    j.snap('expanded read')
    j.link('read-only.md', j.uri('read-only.md'), external=True)
    for label in ['output-only.md', 'fenced.md', 'indented.md']:
        j.link(label, '')
    j.picker([(name, 'cursor') for name in entries])
    j.select(j.uri('table.md', 'cursor'), DOWN * 5)
    j.resize(48)
    j.snap('narrow')
    j.link('table.md', j.uri('table.md', 'cursor'))
    j.stop()


def disabled(j):
    j.start()
    offset = len(j.raw)
    j.request('keyboard only', {'reply': 'PLAIN src/main.ts:42 [LABEL](README.md)'})
    j.no_links(offset)
    if j.mode == 'fullscreen':
        j.click('LABEL', None)
    j.picker([('src/main.ts:42', 'system'), ('README.md', 'system')])
    j.select(j.uri('src/main.ts'))
    j.stop()


def tiny_pdf():
    objects = ['<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Count 1 /Kids [3 0 R] >>',
               '<< /Type /Page /Parent 2 0 R /Resources <<>> /MediaBox [0 0 72 72] >>']
    doc = '%PDF-1.4\n'
    offsets = []
    for i, obj in enumerate(objects, 1):
        offsets.append(len(doc))
        doc += f'{i} 0 obj\n{obj}\nendobj\n'
    table = 'xref\n0 4\n0000000000 65535 f \n' + ''.join(f'{p:010} 00000 n \n' for p in offsets)
    return f'{doc}{table}trailer\n<< /Root 1 0 R /Size 4 >>\nstartxref\n{len(doc)}\n%%EOF\n'


def editors(j):
    j.put('photo.png', base64.b64decode('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='))
    j.put('guide.pdf', tiny_pdf())
    j.put('notes.rtf', r'{\rtf1\ansi File Opener notes\par}')
    for name in ['app.tsx', 'types.d.ts', 'prefs.json', 'example.rs']:
        j.put(name)
    j.start()
    j.resize(320)
    j.notice('/open config', 'default (no config file)')
    j.check(all(part in j.view() for part in [str(j.config), 'defaultEditor=system', 'associations=0',
                                             f'mode={j.mode}']), 'Config reports the isolated path and active defaults')
    defaults = ['src/main.ts', 'README.md', 'photo.png', 'guide.pdf', 'notes.rtf']
    j.request('system defaults', {'reply': ' '.join(defaults)})
    for i, path in enumerate(defaults):
        target = j.uri(path)
        j.link(path, target)
        if j.mode == 'fullscreen':
            j.click(path, target)
        j.picker([(p, 'system') for p in defaults])
        j.select(target, DOWN * i)
    j.check(not j.config.exists(), 'Zero config does not create a settings file')
    j.reload_editor('vscode')
    j.link('src/main.ts', j.uri('src/main.ts', 'vscode'))
    j.reload_editor('vscode', associations={'.ts': 'cursor', '.tsx': 'cursor', '.d.ts': 'zed',
                                            '.md': 'system', '.rs': 'sublime'})
    j.notice('/open status', 'associations=5')
    j.link('src/main.ts', j.uri('src/main.ts', 'cursor'))
    j.config.write_text('{broken')
    j.notice('/open reload', 'file-opener config reload failed')
    choices = [('app.tsx', 'cursor'), ('types.d.ts', 'zed'), ('prefs.json', 'vscode'),
               ('README.md', 'system'), ('example.rs:12:4', 'sublime')]
    j.request('precedence', {'reply': ' '.join(p for p, _ in choices)})
    for i, (path, editor) in enumerate(choices):
        if editor == 'sublime':
            target = ('subl', [str(j.work / 'example.rs') + ':12:4'])
            j.link(path, '' if j.mode == 'regular' else target)
        else:
            target = j.uri(path, editor)
            j.link(path, target)
        if j.mode == 'fullscreen':
            j.click(path, target)
        j.picker(choices)
        j.select(target, DOWN * i)
    special = 'docs/Space $x; sample.txt'
    path = j.put(special)
    dual = {'preferUri': True, 'uri': {'file': 'dual://file{uriPath}', 'line': 'dual://file{uriPath}:{line}'},
            'command': {'executable': '/virtual/dual', 'args': {'file': ['--', '{file}'],
                        'range': ['--range', '{line}-{endLine}', '--', '{file}']}}}
    j.reload_editor('dual', editors={'dual': dual})
    j.request('precision', {'reply': '[RANGE](docs/Space%20$x;%20sample.txt:42-56) [LINE](src/main.ts#L42)'})
    precise = ('dual', ['--range', '42-56', '--', str(path)])
    line = j.uri('src/main.ts', 'dual', ':42')
    j.link('RANGE', j.uri(special, 'dual', ':42'))
    j.link('LINE', line)
    if j.mode == 'fullscreen':
        j.click('RANGE', precise)
        j.click('LINE', line)
    entries = [(special + ':42-56', 'dual'), ('src/main.ts:42', 'dual')]
    j.picker(entries)
    j.select(precise)
    j.picker(entries)
    j.select(line, DOWN)
    j.request('failure', {'reply': 'example.rs'})
    for name, diagnostic in [('missing-editor', 'ENOENT'), ('failing-editor', 'exited with code 17')]:
        command = {'executable': f'/virtual/{name}', 'args': {'file': ['{file}']}}
        j.reload_editor('fixture', editors={'fixture': {'command': command}})
        j.picker([('example.rs', 'fixture')])
        j.select((name, [str(j.work / 'example.rs')]))
        j.check(diagnostic in j.view(), 'The user sees the simulated launcher failure')
    j.stop()


def boundaries(j):
    scripts = ['script.sh', 'script.py', 'shebang.txt']
    for name in scripts:
        j.put(name, '#!/usr/bin/false\n' if name == 'shebang.txt' else 'fixture\n').chmod(0o644)
    direct = ['direct.sh', 'exec-text.txt', 'test.bat', 'test.cmd']
    for name in direct:
        j.put(name, '#!/usr/bin/false\n' if name == 'direct.sh' else 'fixture\n').chmod(
            0o644 if name.endswith(('.bat', '.cmd')) else 0o755)
    blocked = {
        'test.command': 'fixture', 'test.exe': 'fixture', 'test.lnk': 'fixture', 'test.desktop': 'fixture',
        'test.wasm': 'fixture', 'test.o': 'fixture', 'sample.app/note.md': 'fixture',
        'elf.txt': b'\x7fELF', 'mach.txt': b'\xfe\xed\xfa\xce', 'fat.txt': b'\xca\xfe\xba\xbe',
        'pe.txt': b'MZ' + bytes(64), 'wasm.txt': b'\x00asm', 'link.txt': b'L\0\0\0\x01\x14\x02\0',
        'launcher.txt': '[Desktop Entry]\n', 'shortcut.txt': '[InternetShortcut]\n',
        'binary.sh': b'\x00\xff', 'invalid.png': b'\x00not-an-image',
    }
    for name, payload in blocked.items():
        j.put(name, payload)
    (j.work / 'alias.md').symlink_to('test.command')
    os.mkfifo(j.root / 'pipe.txt')
    rejected = [*blocked, 'alias.md', 'missing.md', '../pipe.txt', 'src']
    body = '\n\n'.join(f'{name} [BLOCK{i}]({name})' for i, name in enumerate(rejected))
    body += (f'\n\n[FILE]({j.uri("test.command")}) [REMOTE](file://host/share/file.md)'
             ' [CTRL](README.md%0A) [DIR](src) [UNC](//host/share/file.md)')
    body += ''.join(f'\n\n{name} `{name}` [DENY{i}]({name})' for i, name in enumerate(direct))
    j.start()
    j.check(not j.config.exists(), 'The first rejection pass uses zero config')
    offset = len(j.raw)
    for editor in ('system', 'cursor'):
        if editor == 'cursor':
            j.reload_editor(editor)
        j.request(f'blocked-{editor}', {'reply': body})
        before = (j.requests(), j.messages())
        for i, name in enumerate(direct):
            j.link(name, '')
            j.link(f'DENY{i}', '')
            if j.mode == 'fullscreen':
                j.click(f'DENY{i}', None)
        j.notice('/open', 'No openable files in the latest reply.')
        j.check('Open file' not in j.view(), f'No picker for rejected targets with {editor}')
        j.no_links(offset)
        j.unchanged(before)
    # Keep the transcript free of valid links until both rejection passes are complete.
    j.reload_editor('system')
    j.request('editable text', {'reply': ' '.join(f'{n} [EDIT{i}]({n})' for i, n in enumerate(scripts))})
    before = (j.requests(), j.messages())
    j.notice('/open', 'Configure an explicit editor to open these files.')
    j.check('Open file' not in j.view(), 'No picker for editor-only files with system')
    j.no_links(offset)
    j.reload_editor('cursor')
    for i, name in enumerate(scripts):
        target = j.uri(name, 'cursor')
        j.link(name, target)
        j.link(f'EDIT{i}', target)
        if j.mode == 'fullscreen':
            j.click(name, target)
            j.click(f'EDIT{i}', target)
        j.picker([(n, 'cursor') for n in scripts])
        j.select(target, DOWN * i)
    j.unchanged(before)
    j.stop()


def picker(j):
    j.start()
    j.notice('/open', 'No assistant reply in the current session.')
    j.check(not j.requests() and not j.messages(), 'Empty picker stays local')
    inline_filename(j, 'system', 'docs/notes.md draft.md', ' ')
    j.request('previous', {'reply': 'README.md'})
    j.request('nothing', {'reply': 'Nothing to open.'})
    j.notice('/open', 'No openable files in the latest reply.')
    j.put('replace.md', 'Before')
    j.put('remove.md')
    alias = j.work / 'alias.md'
    alias.symlink_to('replace.md')
    j.request('latest', {'reply': 'replace.md alias.md ./replace.md remove.md missing.md'})
    before = (j.requests(), j.messages())
    entries = [('replace.md', 'system'), ('remove.md', 'system')]
    j.picker(entries)
    j.select(j.uri('replace.md'), DOWN + UP)
    j.picker(entries)
    j.put('new.md', 'After!').replace(j.work / 'replace.md')
    j.keys(ENTER, 'confirm replaced file')
    j.after_action(None)
    j.check('File changed on disk' in j.view(), 'Replacing the file before Enter aborts activation')
    j.picker(entries)
    (j.work / 'remove.md').unlink()
    j.keys(DOWN + ENTER, 'confirm deleted file')
    j.after_action(None)
    j.check('File does not exist' in j.view(), 'Removing the file before Enter aborts activation')
    j.picker(entries[:1])
    j.select(None)
    j.unchanged(before)
    j.request('switch-target', {'reply': 'ALIAS alias.md'})
    if j.mode == 'fullscreen':
        x, y, _ = j.span('alias.md', row_hint='ALIAS')
        j.keys(mouse(x, y) + mouse(x, y, release=True), 'click before symlink replacement')
    else:
        j.picker(entries[:1])
    alias.unlink()
    alias.symlink_to('README.md')
    if j.mode == 'regular':
        j.keys(ENTER, 'confirm after symlink replacement')
    j.after_action(None)
    j.check('File changed on disk' in j.view(), 'Retargeting a symlink aborts activation')
    j.picker([('README.md', 'system')])
    j.select(j.uri('README.md'))
    j.stop()


def transcript(j):
    start = j.span('PLAIN')[1]
    end = j.span('WEB')[1]
    return [[tuple(getattr(j.screen.buffer[y][x], key) for key in pyte.screens.Char._fields)
             for x in range(j.screen.columns)] for y in range(start, end + 1)]


def stock(j):
    reply = ('PLAIN src/main.ts INLINE `src/main.ts:42:8` BARE README.md\n\n'
             '[ALPHA](src/main.ts:42) [BETA](src/main.ts:99) [WEB](https://pi.dev)')
    plan = {'reply': reply, 'thinking': 'thinking-only.md'}
    settings = json.loads((j.agent / 'settings.json').read_text())
    j.save_settings({**settings, 'packages': [path for path, name in zip(settings['packages'], j.packages)
                                             if name != OPENER]})
    j.start(['--no-session'], control=True)
    j.request('baseline user-only.md', plan)
    baseline = transcript(j)
    j.link('src/main.ts', '')
    j.stop()
    j.save_settings(settings)
    j.config.write_text(json.dumps({'version': 1, 'defaultEditor': 'vscode',
                                    'associations': {'.ts': 'cursor', '.tsx': 'cursor'}}))
    j.start()
    if j.case == 'duplicate':
        j.check(j.view().count('Duplicate file-opener extension detected') == 1, 'One duplicate warning')
    initial = {p: digest(p) for p in [j.config, j.work / 'src/main.ts', j.work / 'README.md']}
    j.request('inspect user-only.md', plan)
    before = (j.requests(), j.messages())
    j.check(replies(before[1]) == [reply], 'The saved assistant message preserves the exact Markdown')
    j.check(transcript(j) == baseline, 'Text, spacing, line breaks and cell styles match the control')
    if j.case == 'urls':
        j.check('src/main.ts:99' in j.view() and 'https://pi.dev' in j.view(), 'Link URL display is enabled')
    if j.prefix:
        j.check(j.prefix in j.screen.display[j.span('PLAIN')[1]], 'The theme prefix remains visible')
    j.link('thinking-only.md', '')
    j.link('user-only.md', '')
    main = j.uri('src/main.ts', 'cursor')
    j.link('src/main.ts', main, row_hint='PLAIN')
    j.link('src/main.ts:42:8', main + ':42:8')
    j.link('README.md', j.uri('README.md', 'vscode'))
    j.link('ALPHA', main + ':42')
    j.link('BETA', main + ':99')
    j.link('WEB', 'https://pi.dev', external=True)
    j.launches()
    if j.mode == 'fullscreen':
        j.click('ALPHA', None, offset=5)
        j.click('ALPHA', main + ':42')
        j.click('BETA', main + ':99')
        j.click('WEB', 'https://pi.dev')
        x, y, width = j.span('ALPHA')
        j.copy('ALPHA', mouse(x, y) + mouse(x + width - 1, y, 32) + mouse(x + width - 1, y, release=True))
        j.copy('ALPHA', (mouse(x, y) + mouse(x, y, release=True)) * 2)
        j.keys(mouse(x, y, 64) + mouse(x, y, 65), 'scroll over local link')
        j.after_action(None)
    j.copy(reply)
    entries = [('src/main.ts:42:8', 'cursor'), ('README.md', 'vscode'),
               ('src/main.ts:42', 'cursor'), ('src/main.ts:99', 'cursor')]
    j.picker(entries)
    j.select(None)
    j.picker(entries)
    j.select(main + ':42', DOWN + DOWN)
    j.unchanged(before)
    j.check(all(digest(p) == value for p, value in initial.items()), 'Opening changes neither files nor config')
    j.request('check context', {'reply': 'No references here.'})
    j.check(replies(j.requests()[-1]) == [reply], 'The next request preserves the exact Markdown')
    j.notice('/open', 'No openable files in the latest reply.')
    j.stop()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--doctor', action='store_true')
    parser.add_argument('--mode', choices=('regular', 'fullscreen', 'both'), default='both')
    parser.add_argument('--case', action='append', choices=['all', *CASES])
    parser.add_argument('--keep-evidence', action='store_true')
    args = parser.parse_args()
    if args.doctor:
        print(json.dumps(doctor([OPENER, *THEMES]), indent=2))
        return 0
    cases = list(CASES) if not args.case or 'all' in args.case else args.case
    modes = ('regular', 'fullscreen') if args.mode == 'both' else (args.mode,)
    EVIDENCE.mkdir(parents=True, exist_ok=True)
    run = Path(tempfile.mkdtemp(prefix='pty-', dir=EVIDENCE))
    failed = []
    try:
        for case in cases:
            for mode in modes:
                print(f'Running {case}/{mode}', flush=True)
                j = Journey(run, case, mode)
                ok = False
                try:
                    j.prepare()
                    {'boundaries': boundaries, 'picker': picker, 'editors': editors, 'references': references,
                     'nocolor': disabled, 'disabled': disabled, 'lifecycle': lifecycle, 'home': home,
                     'cli-only': cli_only, 'invalid': invalid, 'switching': switching, 'stream': stream,
                     'wrap': wrap, 'history': history, 'cwd': cwd}.get(case, stock)(j)
                    j.launches(final=True)
                    ok = True
                except Exception:
                    failure = traceback.format_exc()
                    (j.evidence / 'failure.txt').write_text(failure)
                    print(failure, file=sys.stderr)
                finally:
                    if not j.finish(ok):
                        failed.append(f'{case}/{mode}')
        print(json.dumps({'failed': failed, 'cases': len(cases) * len(modes),
                          'evidence': str(run) if args.keep_evidence else None}))
        return int(bool(failed))
    finally:
        if not args.keep_evidence:
            shutil.rmtree(run)


if __name__ == '__main__':
    sys.exit(main())
