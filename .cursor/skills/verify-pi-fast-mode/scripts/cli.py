#!/usr/bin/env python3
"""Exercise Fast Mode through the real Pi PTY and an offline Codex transport."""

import argparse
import base64
import hashlib
import json
import os
from pathlib import Path
import re
import secrets
import shlex
import stat
import subprocess
import sys
import tarfile
import time
import traceback

BASE = Path(__file__).resolve().parent
REPO = BASE.parents[3]
sys.dont_write_bytecode = True
sys.path.insert(0, str(REPO / 'test-support/terminal'))
sys.path.insert(0, str(REPO / '.cursor/skills/verify-pi-inline-skills/scripts'))
from file_collision import BODY_MARKER, FILE_DRAFT, MANUAL_DRAFT, install_collision_fixture, pick_colliding_file
from live_event_records import read_records
from pty_journey import PtyJourney

PI_VERSION = json.loads((REPO / 'package.json').read_text())['devDependencies']['@earendil-works/pi-coding-agent']
EVIDENCE = REPO / '.tmp/verify-pi-fast-mode'
THEMES = {'codex-ui': 'codex-pi', 'claude-code-ui': 'claude-code', 'antigravity-ui': 'antigravity-pi'}
COMBINED = {
    'combined-stock': ('inline-skills', 'fast-mode'),
    'combined-codex': ('codex-ui', 'inline-skills', 'fast-mode'),
    'combined-codex-reverse': ('fast-mode', 'inline-skills', 'codex-ui'),
    'combined-claude': ('claude-code-ui', 'inline-skills', 'fast-mode'),
    'combined-claude-reverse': ('fast-mode', 'inline-skills', 'claude-code-ui'),
    'combined-antigravity': ('antigravity-ui', 'inline-skills', 'fast-mode'),
    'combined-antigravity-reverse': ('fast-mode', 'inline-skills', 'antigravity-ui'),
}
CATALOG_STARTUP = {
    'catalog-startup': ('fast-mode',),
    'catalog-startup-combined': ('inline-skills', 'fast-mode', 'antigravity-ui', 'file-opener'),
    'catalog-startup-override': ('fast-mode',),
    'catalog-startup-offline': ('fast-mode',),
    'catalog-startup-observed': ('fast-mode',),
    'catalog-startup-foreign': ('fast-mode',),
}
CASES = {
    'offline': ('fast-mode',),
    'stock': ('fast-mode',),
    'partial-settings': ('fast-mode',),
    'cli-overrides': ('fast-mode',),
    'invalid-settings': ('fast-mode',),
    'standard-only': ('fast-mode',),
    'unsupported-provider': ('fast-mode',),
    'non-oauth': ('fast-mode',),
    'foreign-provider': ('fast-mode',),
    'nocolor': ('fast-mode',),
    'duplicate': ('fast-mode', 'fast-mode'),
    'codex-theme-first': ('codex-ui', 'fast-mode'),
    'codex-fast-first': ('fast-mode', 'codex-ui'),
    'claude-theme-first': ('claude-code-ui', 'fast-mode'),
    'claude-fast-first': ('fast-mode', 'claude-code-ui'),
    'sticky': ('fast-mode',),
    'fallback': ('fast-mode',),
    'catalog-lifecycle': ('fast-mode',),
    'catalog-slow-picker': ('fast-mode',),
    'catalog-slow-turn': ('fast-mode',),
    'catalog-retry-success': ('fast-mode',),
    'catalog-retry-failure': ('fast-mode',),
    'catalog-auto-recovery': ('fast-mode',),
    **CATALOG_STARTUP,
    **COMBINED,
}
SOL, ASTRA, PLAIN = 'gpt-6.2-sol', 'gpt-6.2-astra', 'gpt-plain'
BOLT = '\U000f140b'
FAST_BADGE = f'{BOLT} fast'
ULTRA_BADGE = f'{BOLT * 2} ultrafast'
DOWN, ESC, ENTER = b'\x1b[B', b'\x1b', b'\r'
REPLY = 'Mock response complete.'
REJECTION = 'Fixture service tier rejected before generation.'
UNAVAILABLE = 'Fast mode is unavailable for this model.'
CHECKING = 'Checking Fast mode availability…'
CHECK_FAILED = "Couldn't check Fast mode availability. Try again in a moment."
DUPLICATE = 'Duplicate fast-mode extension detected; second instance staying idle.'
SGR = re.compile(rb'\x1b\[[0-9;:]*m')
PI_LINE_RESET = b'\x1b[0m\x1b]8;;\x07'
ALERT = re.compile(r'\b(?:Warning|Error):|UnhandledPromiseRejection|Failed to load|project is not trusted|\[Extension (?:warning|error)\]', re.I)


def write_json(path, value):
    path.write_text(json.dumps(value, ensure_ascii=False, indent=2) + '\n')


def doctor():
    cmd = ['node', '--input-type=module', '-e',
           'import {inspectPiHost} from "./scripts/pi-host.mjs"; console.log(JSON.stringify(inspectPiHost()))']
    host = json.loads(subprocess.run(cmd, cwd=REPO, check=True, capture_output=True, text=True, timeout=10).stdout)
    if set(host['versions'].values()) != {PI_VERSION}:
        raise RuntimeError(f'Fast Mode acceptance needs the Pi {PI_VERSION} host and adapters')
    plugins = {}
    for name in ('fast-mode', 'inline-skills', 'file-opener', *THEMES):
        path = REPO / 'extensions' / name
        manifest = json.loads((path / 'package.json').read_text())
        resources = manifest['pi']
        expected_themes = [f'./themes/{THEMES[name]}.json'] if name in THEMES else []
        if resources.get('extensions') != ['./dist/index.js'] or resources.get('themes', []) != expected_themes:
            raise ValueError(f'Unexpected Pi resources for {name}: {resources}')
        for entry in resources['extensions'] + expected_themes:
            if not (path / entry).is_file():
                raise FileNotFoundError(f'{name}: {entry} is missing; run pnpm run build')
        digests = {file: hashlib.sha256((path / file).read_bytes()).hexdigest() for file in manifest['files']}
        plugins[name] = {
            'resources': resources, 'dependencies': manifest.get('dependencies', {}),
            'sha256': digests['dist/index.js'], 'filesSha256': digests,
        }
    return {'host': host, 'plugins': plugins}


def fixture_auth(plan):
    def encode(value):
        return base64.urlsafe_b64encode(json.dumps(value).encode()).decode().rstrip('=')

    account = 'offline-fixture-account'
    access = '.'.join((encode({'alg': 'HS256'}), encode({
        'sub': 'offline-fixture-user', 'https://api.openai.com/auth': {
            'chatgpt_account_id': account, 'chatgpt_plan_type': plan,
        },
    }), secrets.token_urlsafe(32)))
    return {'openai-codex': {
        'type': 'oauth', 'access': access, 'refresh': secrets.token_urlsafe(32),
        'expires': int(time.time() * 1000) + 86_400_000, 'accountId': account,
    }}


class Journey(PtyJourney):
    def __init__(self, case, mode, health):
        def preflight(evidence, label):
            path = evidence / f'doctor-{label}.json'
            write_json(path, health)
            return path.name

        super().__init__(REPO, mode, f'fast-mode-{case}', preflight)
        old_root = self.root
        EVIDENCE.mkdir(parents=True, exist_ok=True)
        self.evidence.rename(EVIDENCE / self.evidence.name)
        self.evidence = EVIDENCE / self.evidence.name
        self.root = self.evidence / old_root.name
        self.env = {key: value.replace(str(old_root), str(self.root)) for key, value in self.env.items()}
        self.case = case
        self.plugins = health['plugins']
        self.agent = self.root / 'agent'
        self.config = self.agent / 'fast-mode.json'
        self.host = ['node', '--import', str(BASE / 'transport.mjs'), health['host']['cli']]
        self.theme = next((THEMES[name] for name in CASES[case] if name in THEMES), 'dark')

    def prepare(self):
        self.save_settings({
            'quietStartup': True, 'defaultProjectTrust': 'always', 'transport': 'sse',
            'cacheWarming': 'off', 'compaction': {'enabled': False}, 'retry': {'enabled': False},
            'theme': self.theme,
        })
        write_json(self.agent / 'models.json', {'providers': {'openai-codex': {
            'models': [{'id': model, 'reasoning': True} for model in (SOL, ASTRA, PLAIN)],
        }}})
        self.configure_transport('offline' if self.case == 'offline' else 'pro-200', self.case == 'fallback')
        subprocess.run(['git', 'init', '--initial-branch', 'fixture', str(self.root / 'workspace')],
                       env={**self.env, 'GIT_CONFIG_NOSYSTEM': '1'}, check=True, capture_output=True, timeout=5)
        # Packed plugins resolve their Pi peers from the pinned checkout, as an installed Pi would.
        (self.root / 'node_modules').symlink_to(REPO / 'node_modules', target_is_directory=True)

    def configure_transport(self, plan, reject=False, *, catalog=()):
        write_json(self.root / 'transport.json', {'plan': plan, 'rejectUltrafast': reject, 'catalog': catalog})
        write_json(self.agent / 'auth.json', fixture_auth(plan))
        (self.agent / 'auth.json').chmod(0o600)
        if plan == 'offline':
            self.env['PI_OFFLINE'] = '1'
        else:
            self.env.pop('PI_OFFLINE', None)

    def install_packages(self):
        expected = []
        for index, name in enumerate(CASES[self.case], 1):
            tarball = self.root / f'{name}.tgz'
            if not tarball.exists():
                self.run_install_step(
                    ['pnpm', 'pack', '--json', '--out', str(tarball)], REPO / 'extensions' / name, f'pack-{name}',
                )
            destination = self.root / f'installed-{index}'
            with tarfile.open(tarball) as archive:
                archive.extractall(destination, filter='data')
            package = destination / 'package'
            self.check(all(hashlib.sha256((package / file).read_bytes()).hexdigest() == sha
                           for file, sha in self.plugins[name]['filesSha256'].items()),
                       f'Packed {name} matches the inspected build, including deferred files')
            self.run_install_step([*self.host, 'install', str(package)], self.root / 'workspace', f'install-{index}-{name}')
            expected.append(package)
        recorded = json.loads((self.agent / 'settings.json').read_text())['packages']
        self.check([(self.agent / entry).resolve() for entry in recorded] == expected,
                   f'Pi records the package paths in load order: {CASES[self.case]}')

    def run_install_step(self, cmd, cwd, label):
        result = subprocess.run(cmd, cwd=cwd, env={**self.env, 'PI_OFFLINE': '1',
                                'pnpm_config_offline': 'true', 'pnpm_config_ignore_scripts': 'true',
                                'pnpm_config_verify_deps_before_run': 'false'},
                                capture_output=True, timeout=30)
        (self.evidence / f'{label}.stdout').write_bytes(result.stdout)
        (self.evidence / f'{label}.stderr').write_bytes(result.stderr)
        self.install_records.append({'command': cmd, 'exitCode': result.returncode})
        self.check(result.returncode == 0, f'{label} exits normally')

    def start(self, extra=None, *, model=SOL, provider='openai-codex'):
        self.model = model
        self.cli = [*self.host, '--no-context-files', '--no-prompt-templates', '--use-theme', self.theme,
                    '--session-dir', str(self.root / 'sessions'), '--provider', provider, '--model', model,
                    '--thinking', 'low']
        self.ready_from = len(self.records())
        super().start(extra)

    def start_default(self, args):
        self.model = SOL
        self.ready_from = len(self.records())
        # The shared launcher appends --tui-mode. Select the mode via settings instead so
        # Pi receives the same argv as a plain interactive launch, preserving the PTY PID.
        self.cli = ['/bin/sh', '-c', 'exec ' + shlex.join([*self.host, *args]), 'pi-default']
        super().start()

    def wait(self, predicate, label, seconds=30):
        # The shared driver defaults to an extension's readiness event. This journey
        # observes the real model footer and the transport preload instead.
        if label == 'ready':
            return super().wait(lambda: self.model in self.view() and any(
                event['type'] == 'transport_ready' for event in self.records()[self.ready_from:]), label, 10)
        return super().wait(predicate, label, seconds)

    def observe(self, condition, description):
        self.assertions.append({'assertion': description, 'passed': bool(condition)})
        print(f'{"PASS" if condition else "FAIL"} [{self.case}/{self.mode}] {description}', flush=True)

    def seen(self, word, label):
        self.wait(lambda: word in self.view(), label, seconds=7)
        self.settle(.15)
        self.snap(label)

    def wait_frame(self, predicate, label, seconds=5):
        # Pi's synchronized redraw can span multiple PTY reads.
        self.wait(lambda: self.raw.rfind(b'\x1b[?2026h') <= self.raw.rfind(b'\x1b[?2026l') and predicate(),
                  label, seconds)

    def choose_command(self, command):
        self.keys(command.encode(), f'Type {command}')
        self.settle(.12)
        self.keys(ENTER, f'Submit {command} with one Enter')

    def keys_and_settle(self, data, label):
        self.keys(data, label)
        self.settle(.12)

    def width(self, width):
        self.resize(width)
        self.snap(f'width-{width}')

    def rows(self):
        return [row.rstrip() for row in self.screen.display]

    def badge_rows(self):
        footer_at, _ = self.footer()
        rows = self.rows()
        return [(index, row) for index, row in enumerate(rows) if BOLT in row
                and (self.theme in THEMES.values() or index >= footer_at >= 0)]

    def observe_badge(self, count, label, text=None):
        badge = self.badge_rows()
        self.snap(label)
        self.observe(len(badge) == bool(count) and sum(row.count(BOLT) for _, row in badge) == count
                     and (count != 2 or BOLT * 2 in badge[0][1])
                     and (text is None or text in badge[0][1]), f'{label}: {count} bolt(s) at one footer location')

    def footer(self):
        markers = ('⏵⏵ thinking', '! for bash mode') if self.theme == THEMES['claude-code-ui'] else (self.model,)
        return next(((i, row) for i, row in reversed(list(enumerate(self.rows())))
                     if any(marker in row for marker in markers)), (-1, ''))

    def footer_bolt_colors(self):
        row, _ = self.footer()
        return [cell.fg for cell in self.screen.buffer[row].values() if cell.data == BOLT] if row >= 0 else []

    def persisted(self):
        return json.loads(self.config.read_text()) if self.config.exists() else {}

    def set_tier(self, argument, expected):
        self.choose_command(f'/fast {argument}')
        self.wait(lambda: self.persisted().get('desired') == expected, f'persist-{argument}', seconds=4)
        self.settle(.15)

    def picker(self, labels, label):
        self.command('/fast')
        self.expect_picker(labels, label)

    def expect_picker(self, labels, label):
        self.wait_frame(lambda: any(row.strip() == 'Speed' for row in self.rows()), label)
        rows = self.rows()
        header = next(i for i, row in enumerate(rows) if row.strip() == 'Speed')
        hint = next(i for i in range(header + 1, len(rows)) if '↑↓ navigate' in rows[i])
        actual = [row.strip().lstrip('→❯›> ') for row in rows[header + 1:hint] if row.strip()]
        self.observe(actual == labels, f'{label}: picker rows are {actual!r}; expected {labels!r}')

    def switch_model(self, model):
        self.command(f'/model openai-codex/{model}')
        self.model = model
        self.wait(lambda: self.footer()[0] >= 0, f'model-{model}', seconds=5)
        self.settle(.15)

    def requests(self):
        return [event for event in self.records() if event['type'] == 'response']

    def catalog_gets(self):
        return [event for event in self.records() if event['type'] == 'fetch' and event['method'] == 'GET'
                and event['pathname'] == '/backend-api/codex/models']

    def catalog_responses(self):
        return [event for event in self.records() if event['type'] == 'catalog_response']

    def observe_catalog(self, statuses):
        gets = len(self.catalog_gets())
        responses = [event['status'] for event in self.catalog_responses()]
        aborts = [event for event in self.records() if event['type'] == 'catalog_aborted']
        self.observe(gets == len(statuses) and responses == statuses and not aborts,
                     f'Catalog GETs: {gets}, responses: {responses}, aborts: {len(aborts)}; expected {statuses} with no aborts')

    def assistant_messages(self):
        return [record['message'] for path in (self.root / 'sessions').rglob('*.jsonl')
                for record in read_records(path)
                if record.get('type') == 'message' and record.get('message', {}).get('role') == 'assistant']

    def reply_count(self):
        return sum(message.get('stopReason') == 'stop' for message in self.assistant_messages())

    def submit(self, prompt, label):
        before = self.reply_count()
        self.command(prompt)
        self.expect_reply(label, before)

    def observe_turn(self, prompt, label, tier):
        before = len(self.requests())
        self.submit(prompt, label)
        actual = [(event['model'], event['tier'], event['hasTier'], event['status'])
                  for event in self.requests()[before:]]
        expected = [(self.model, tier, tier is not None, 200)]
        self.observe(actual == expected, f'{label}: model, tier, field present and status were {actual!r}; expected {expected!r}')

    def expect_reply(self, label, before=0):
        self.wait(lambda: self.reply_count() > before, f'{label}-saved', seconds=5)
        self.seen(REPLY, label)

    def finish(self, passed):
        # Keep only the synthetic test outputs useful for debugging, without archiving OAuth material.
        if self.fd is not None:
            self.snap('last-frame')
        try:
            return super().finish(passed)
        finally:
            (self.evidence / 'agent/auth.json').unlink(missing_ok=True)


def menu_labels(active, *, ultra=True):
    labels = [('default', 'Standard'), ('priority', f'{BOLT} Fast')]
    if ultra:
        labels.append(('ultrafast', f'{BOLT * 2} Ultrafast'))
    return [label + ('  ✓' if tier == active else '') for tier, label in labels]


def offline(j):
    j.check(not j.config.exists(), 'Cold offline startup has no speed settings')
    j.start()
    j.observe_badge(0, 'offline-standard')
    j.command('/fast')
    j.seen(UNAVAILABLE, 'offline-unavailable')
    j.observe(any(row.strip() == UNAVAILABLE for row in j.rows()), 'Offline availability notice is informational')
    j.observe(not ALERT.search(SGR.sub(b'', j.raw).decode('utf-8', 'replace')), 'Cold offline startup has no warning or error')
    j.stop()
    j.observe(not any(e['type'] in ('fetch', 'blocked') for e in j.records()), 'PI_OFFLINE=1 makes zero network attempts')


def stock(j):
    j.check(not j.config.exists(), 'Cold startup has no speed settings')
    j.start()
    j.seen(FAST_BADGE, 'stock-cold-fast-ready')
    j.observe_badge(1, 'stock-cold-fast-footer', FAST_BADGE)
    j.observe_turn('Verify the first request uses the default Fast tier.', 'stock-cold-fast-reply', 'priority')
    j.observe((BOLT * 2).encode() not in SGR.sub(b'', j.raw), 'Cold startup and first reply never paint an Ultrafast badge')
    j.observe(not j.config.exists(), 'Default Fast leaves fast-mode.json absent')
    j.picker(menu_labels('priority'), 'stock-default-fast-picker')
    j.keys_and_settle(ESC, 'Close Speed')
    j.set_tier('ultra', 'ultrafast')
    j.observe_badge(2, 'stock-ultrafast', f'{BOLT * 2} ultrafast')
    j.set_tier('fast', 'priority')
    j.observe_badge(1, 'stock-fast', f'{BOLT} fast')
    before_status = len(j.raw)
    j.choose_command('/fast status')
    j.seen(f'{BOLT} Fast', 'stock-status')
    j.observe(f'{BOLT} Fast'.encode() in SGR.sub(b'', j.raw[before_status:]), 'A single Enter prints the active Fast status')
    j.set_tier('off', 'default')
    j.observe_badge(0, 'stock-off')
    j.observe(j.persisted() == {'version': 1, 'desired': 'default'} and stat.S_IMODE(j.config.stat().st_mode) == 0o600,
              '/fast off saves the explicit Standard preference with file mode 0600')
    saved = j.config.read_bytes()
    j.observe_turn('Verify the explicit choice takes effect immediately.', 'stock-off-reply', None)
    j.stop()
    j.start()
    j.observe_badge(0, 'stock-restarted-standard')
    j.picker(menu_labels('default'), 'stock-restarted-standard-picker')
    j.keys_and_settle(ESC, 'Close Speed')
    j.observe_turn('Verify the saved Standard choice after restart.', 'stock-restarted-reply', None)
    j.command('/new')
    j.wait_frame(lambda: 'New session started' in j.view(), 'stock-new-session')
    j.observe_badge(0, 'stock-new-standard')
    j.observe_turn('Verify the saved Standard choice in the new session.', 'stock-new-reply', None)
    j.stop()
    j.observe(j.config.read_bytes() == saved, 'Restart and /new preserve the saved Standard preference')


def partial_settings(j):
    for name, model, settings in (
        ('shortcut', ASTRA, {'version': 1, 'shortcut': 'ctrl+shift+f'}),
        ('icon-style', SOL, {'version': 1, 'iconStyle': 'nerd'}),
    ):
        write_json(j.config, settings)
        j.actions.append({'fastModeSettingsSeed': settings})
        saved = j.config.read_bytes()
        j.start(model=model)
        j.seen(FAST_BADGE, f'{name}-fast-ready')
        j.observe_badge(1, f'{name}-fast-footer', FAST_BADGE)
        j.observe_turn('Verify settings without a speed preference still use Fast.', f'{name}-fast-reply', 'priority')
        j.stop()
        j.observe(j.config.read_bytes() == saved, f'Using default Fast preserves the {name} settings')


def cli_overrides(j):
    j.check(not j.config.exists(), 'The CLI default override starts without speed settings')
    j.start(['--service-tier', 'default'])
    j.observe_badge(0, 'cli-default-startup-footer')
    j.observe_turn('Verify the startup flag disables default Fast.', 'cli-default-reply', None)
    j.picker(menu_labels('default'), 'cli-default-picker')
    j.keys_and_settle(ESC, 'Close Speed')
    j.observe_badge(0, 'cli-default-footer')
    j.stop()
    j.observe(not j.config.exists(), 'The CLI default override leaves fast-mode.json absent')

    for override, desired, badge, bolts in (
        ('priority', 'ultrafast', FAST_BADGE, 1),
        ('ultrafast', 'default', ULTRA_BADGE, 2),
    ):
        write_json(j.config, {'version': 1, 'desired': desired})
        saved = j.config.read_bytes()
        before = j.config.stat()
        j.start(['--service-tier', override])
        j.seen(badge, f'cli-{override}-ready')
        j.observe_badge(bolts, f'cli-{override}-footer', badge)
        j.observe_turn('Verify the startup flag takes precedence over saved settings.', f'cli-{override}-reply', override)
        j.picker(menu_labels(override), f'cli-{override}-picker')
        j.keys_and_settle(ESC, 'Close Speed')
        j.stop()
        after = j.config.stat()
        j.observe(j.config.read_bytes() == saved and (after.st_ino, after.st_mtime_ns) == (before.st_ino, before.st_mtime_ns),
                  f'The CLI {override} override leaves the saved {desired} preference untouched')

    j.start()
    j.observe_turn('Verify a restart without the flag uses the saved preference.', 'cli-override-ended-reply', None)
    j.observe_badge(0, 'cli-override-ended-footer')
    j.stop()


def invalid_settings(j):
    for name, contents in (
        ('corrupt-json', b'{"version": 1, "desired": "ultrafast"'),
        ('non-object', b'["priority"]\n'),
        ('future-version', b'{"version": 999, "desired": "ultrafast"}\n'),
        ('unknown-desired', b'{"version": 1, "desired": "turbo"}\n'),
        ('null-desired', b'{"version": 1, "desired": null}\n'),
        ('unreadable', b'{"version": 1, "desired": "ultrafast"}\n'),
    ):
        j.config.write_bytes(contents)
        j.config.chmod(0o600)
        if name == 'unreadable':
            j.config.chmod(0)
        before = j.config.stat()
        j.actions.append({'fastModeSettingsSeed': contents.decode(), 'fileMode': oct(stat.S_IMODE(before.st_mode))})
        try:
            if name == 'unreadable':
                j.check(not os.access(j.config, os.R_OK), 'The isolated process cannot read the permission-denied fixture')
            j.start()
            j.observe_turn('Verify invalid settings fall back to Standard.', f'{name}-standard-reply', None)
            j.picker(menu_labels('default'), f'{name}-standard-picker')
            j.keys_and_settle(ESC, 'Close Speed')
            j.observe_badge(0, f'{name}-standard-footer')
            if name in ('corrupt-json', 'future-version'):
                j.choose_command('/fast ultra')
                j.settle()
            j.stop()
            after = j.config.stat()
            j.observe((after.st_ino, after.st_mtime_ns, after.st_mode) ==
                      (before.st_ino, before.st_mtime_ns, before.st_mode),
                      f'{name}: the original settings file was neither replaced nor rewritten')
        finally:
            if name == 'unreadable' and j.config.exists():
                j.config.chmod(0o600)
        j.observe(j.config.read_bytes() == contents, f'{name}: original settings bytes are preserved')


def standard_only(j):
    j.check(not j.config.exists(), 'Cold Standard-only startup has no speed settings')
    j.start(model=PLAIN)
    j.observe_turn('Verify a Standard-only model sends no speed tier.', 'plain-model-reply', None)
    j.observe_badge(0, 'plain-model-footer')
    j.command('/fast')
    j.seen(UNAVAILABLE, 'plain-model')
    j.observe(any(row.strip() == UNAVAILABLE for row in j.rows()), 'Standard-only availability notice is informational')
    j.observe(not any(row.strip() == 'Speed' for row in j.rows()), 'Standard-only model shows an availability notice instead of a picker')
    j.observe(not ALERT.search(SGR.sub(b'', j.raw).decode('utf-8', 'replace')), 'Cold Standard-only startup and turn have no warning or error')
    j.stop()


def ineligible_route(j):
    j.check(not j.config.exists(), 'Cold start has no speed settings')
    if j.case == 'foreign-provider':
        j.start(['--extension', str(BASE / 'foreign-provider.ts')])
    else:
        provider = 'openai-codex' if j.case == 'non-oauth' else 'fixture-gateway'
        if j.case == 'non-oauth':
            write_json(j.agent / 'auth.json', {})
        j.env['VERIFY_GATEWAY_KEY'] = 'fixture-gateway-key'
        write_json(j.agent / 'models.json', {'providers': {provider: {
            'baseUrl': 'https://gateway.invalid/v1',
            'apiKey': '$VERIFY_GATEWAY_KEY',
            'api': 'openai-responses',
            'models': [{'id': SOL, 'reasoning': True}],
        }}})
        j.start(provider=provider)
    j.observe_turn('Verify the configured route stays at Standard.', f'{j.case}-reply', None)
    j.observe_badge(0, f'{j.case}-footer')
    j.observe(not ALERT.search(SGR.sub(b'', j.raw).decode('utf-8', 'replace')),
              f'{j.case}: startup and first reply have no warning or error')
    posts = [(event['origin'], event['pathname']) for event in j.records()
             if event['type'] == 'fetch' and event['method'] == 'POST']
    if j.case == 'foreign-provider':
        j.observe(posts == [('https://chatgpt.com', '/backend-api/codex/responses')],
                  f'The foreign provider forwards to the official OAuth endpoint: {posts!r}')
        foreign = [event['model'] for event in j.records() if event['type'] == 'foreign_provider_request']
        j.observe(foreign == [SOL], f'The foreign provider owns the first request: {foreign!r}')
    else:
        j.observe(posts == [('https://gateway.invalid', '/v1/responses')], f'The API-key gateway receives the first request: {posts!r}')
    j.stop()


def nocolor(j):
    j.env['NO_COLOR'] = '1'
    j.start()
    before = len(j.raw)
    j.set_tier('ultra', 'ultrafast')
    j.observe_badge(2, 'nocolor-ultrafast')
    bolt_at = j.badge_rows()[-1][0]
    bolt_cells = [cell for cell in j.screen.buffer[bolt_at].values() if cell.data == BOLT]
    badge = (BOLT * 2 + ' ultrafast').encode()
    badge_frames = [part for part in re.split(rb'\r|\n|\x1b\[[0-9;]*[Hf]', j.raw[before:])
                    if badge in SGR.sub(b'', part)]
    j.observe(len(bolt_cells) == 2 and all(c.fg == 'default' for c in bolt_cells), 'Both speed glyphs use the terminal default foreground under NO_COLOR=1')
    # Pi terminates every line with a reset and hyperlink close, including plain lines.
    j.observe(bool(badge_frames) and all(not SGR.search(part.replace(PI_LINE_RESET, b'', 1)) for part in badge_frames),
              'The stock NO_COLOR badge adds zero SGR modifiers to the host line')
    j.stop()


def duplicate(j):
    j.start()
    j.set_tier('ultra', 'ultrafast')
    j.observe_badge(2, 'duplicate-single-footer')
    j.submit('Verify duplicate installs deliver one reply.', 'duplicate-reply')
    j.observe([(r['tier'], r['status']) for r in j.requests()] == [('ultrafast', 200)], 'One owner sends one accelerated foreground request')
    j.observe(sum(e['type'] == 'fetch' and e['method'] == 'GET' for e in j.records()) == 1, 'One owner fetches the catalog once')
    # Fullscreen Pi replays the transcript when leaving the alternate screen.
    raw = SGR.sub(b'', j.raw)
    j.observe(raw.count(DUPLICATE.encode()) == 1 and j.view().count(DUPLICATE) == 1,
              'Two installed Fast Mode copies show one duplicate warning in the live TUI')
    j.stop()


def sticky(j):
    j.start()
    j.picker(menu_labels('priority'), 'sticky-initial-picker')
    j.keys_and_settle(DOWN, 'Move from Standard to Fast')
    j.keys_and_settle(DOWN, 'Move from Fast to Ultrafast')
    j.keys_and_settle(ENTER, 'Select Ultrafast')
    j.seen(f'{BOLT * 2} ultrafast', 'sticky-picked-ultrafast')
    j.switch_model(ASTRA)
    j.seen(f'{BOLT} fast', 'sticky-astra-fast')
    j.observe_badge(1, 'sticky-astra-footer')
    j.picker(menu_labels('priority', ultra=False), 'sticky-astra-picker')
    j.keys_and_settle(ESC, 'Close Speed')
    j.submit('Verify the Fast-only model uses priority.', 'sticky-astra-reply')
    j.observe([(r['model'], r['tier']) for r in j.requests()] == [(ASTRA, 'priority')], 'Fast-only Astra sends exactly one priority request')
    j.switch_model(SOL)
    j.seen(f'{BOLT * 2} ultrafast', 'sticky-sol-restored')
    j.stop()
    saved = j.config.read_bytes()
    j.configure_transport('pro-100')
    j.start()
    j.seen(f'{BOLT} fast', 'restart-pro-100-fast')
    j.observe(BOLT * 2 not in SGR.sub(b'', j.raw).decode('utf-8', 'replace'), 'Downgraded startup never paints stale Ultrafast, including during catalog load')
    j.picker(menu_labels('priority', ultra=False), 'restart-pro-100-picker')
    j.keys_and_settle(ESC, 'Close Speed')
    j.stop()
    j.observe(j.config.read_bytes() == saved and j.persisted().get('desired') == 'ultrafast', 'Account downgrade preserves the user intent on disk')


def fallback(j):
    j.start()
    j.set_tier('ultra', 'ultrafast')
    j.observe_badge(2, 'fallback-before')
    offset = len(j.raw)
    j.submit('Verify an unsupported service tier is retried silently.', 'fallback-reply')
    j.seen(f'{BOLT} fast', 'fallback-fast-footer')
    requests = [(e['model'], e['tier'], e['encoding'], e['status']) for e in j.requests()]
    j.observe(requests == [(SOL, 'ultrafast', 'zstd', 400), (SOL, 'priority', 'zstd', 200)],
              f'Native SSE attempts once at each speed: {requests!r}')
    messages = j.assistant_messages()
    j.observe(len(messages) == 1 and messages[0].get('stopReason') == 'stop'
              and [part.get('text') for part in messages[0]['content']] == [REPLY], 'The session stores one successful assistant reply')
    text = SGR.sub(b'', j.raw[offset:]).decode('utf-8', 'replace')
    j.observe(j.view().count(REPLY) == 1 and REJECTION not in text and not ALERT.search(text),
              'The PTY shows one reply and never paints the rejected attempt as an error')
    j.observe_badge(1, 'fallback-final-footer')
    j.picker(menu_labels('priority', ultra=False), 'fallback-limited-picker')
    j.keys_and_settle(ESC, 'Close Speed')
    j.stop()


def start_with_catalog(j, *responses):
    j.configure_transport('pro-200', catalog=responses)
    # Start as a user who previously chose Ultrafast, before the catalog is known.
    write_json(j.config, {'version': 1, 'desired': 'ultrafast'})
    j.config.chmod(0o600)
    j.start()


def catalog_lifecycle(j):
    j.configure_transport('pro-200', catalog=({}, {'delayMs': 1200}))
    j.start()
    j.set_tier('ultra', 'ultrafast')
    j.submit('Verify the original session uses Ultrafast.', 'before-new-reply')
    j.command('/new')
    j.wait_frame(lambda: 'New session started' in j.view(), 'new-session')
    j.observe_badge(2, 'new-session-footer', ULTRA_BADGE)
    j.picker(menu_labels('ultrafast'), 'new-session-picker')
    j.keys_and_settle(ESC, 'Close Speed')
    j.submit('Verify the next session immediately uses Ultrafast.', 'after-new-reply')
    tiers = [r['tier'] for r in j.requests()]
    j.observe(tiers == ['ultrafast', 'ultrafast'], f'Sessions before and after /new both send Ultrafast: {tiers}')
    j.observe_catalog([200])
    j.command('/reload')
    j.wait_frame(lambda: 'Reloaded keybindings, extensions' in j.view(), 'reload-complete')
    j.observe_badge(0, 'reload-awaiting-catalog')
    j.observe(len(j.catalog_responses()) == 1, 'The reload frame clears the badge while the new GET is pending')
    j.wait(lambda: len(j.catalog_responses()) >= 2, 'reload-catalog-response', seconds=5)
    j.seen(ULTRA_BADGE, 'reload-footer')
    j.observe_catalog([200, 200])
    j.stop()


def catalog_slow_picker(j):
    start_with_catalog(j, {'delayMs': 3500})
    j.observe_badge(0, 'slow-picker-before')
    j.command('/fast')
    start = j.actions[-1]['at']
    j.wait_frame(lambda: any(row.strip() == CHECKING for row in j.rows()), 'slow-picker-checking', seconds=3)
    elapsed = time.monotonic() - start
    j.observe(1.25 <= elapsed <= 2.25, f'/fast shows an info hint at {elapsed:.3f}s (expected about 1.5s)')
    j.observe(not j.catalog_responses(), 'The hint appears while the catalog is still pending')
    j.expect_picker(menu_labels('ultrafast'), 'slow-picker-speed')
    j.keys_and_settle(ESC, 'Close Speed')
    j.seen(ULTRA_BADGE, 'slow-picker-footer')
    j.observe_catalog([200])
    j.stop()


def catalog_slow_turn(j):
    start_with_catalog(j, {'delayMs': 3500})
    j.observe_badge(0, 'slow-turn-before')
    j.command('Verify the first turn sends Standard while the catalog is pending.')
    start = j.actions[-1]['at']
    j.wait(lambda: j.requests(), 'slow-turn-first-request', seconds=5)
    elapsed = time.monotonic() - start
    j.observe(1.75 <= elapsed <= 2.50, f'First POST appears at {elapsed:.3f}s (expected about 2s)')
    j.expect_reply('slow-turn-standard-reply')
    j.seen(ULTRA_BADGE, 'slow-turn-recovered-footer')
    j.submit('Verify the next turn sends Ultrafast after the catalog arrives.', 'slow-turn-ultrafast-reply')
    events = j.records()
    transitions = [(event['type'], event.get('tier')) for event in events
                   if event['type'] in ('response', 'catalog_response')]
    j.observe(transitions == [('response', None), ('catalog_response', None), ('response', 'ultrafast')],
              f'Standard POST, catalog completion, then Ultrafast POST: {transitions}')
    j.observe_catalog([200])
    j.stop()


def catalog_retry(j):
    succeeds = j.case == 'catalog-retry-success'
    retry_status = 200 if succeeds else 503
    start_with_catalog(j, {'status': 503}, {'status': retry_status})
    j.wait(lambda: j.catalog_responses(), 'retry-initial-failure', seconds=5)
    j.observe_badge(0, 'retry-before')
    saved = j.config.read_bytes()
    before = j.config.stat()
    raw_offset = len(j.raw)
    j.command('/fast')
    if succeeds:
        j.expect_picker(menu_labels('ultrafast'), 'retry-success-picker')
        j.keys_and_settle(ESC, 'Close Speed')
        j.seen(ULTRA_BADGE, 'retry-success-footer')
    else:
        j.seen(f'Warning: {CHECK_FAILED}', 'retry-transient-warning')
        j.observe_badge(0, 'retry-failure-footer')
    rendered = SGR.sub(b'', j.raw[raw_offset:]).decode('utf-8', 'replace')
    j.observe(UNAVAILABLE not in rendered, 'A transient catalog error never paints the unsupported-model notice')
    gets = j.catalog_gets()
    j.check(len(gets) >= 2, '/fast issues a second catalog GET')
    elapsed = (gets[1]['elapsedMs'] - j.catalog_responses()[0]['elapsedMs']) / 1000
    j.observe(0 <= elapsed < 5, f'/fast sends a new GET {elapsed:.3f}s after the initial 503, within the 15s backoff')
    j.observe_catalog([503, retry_status])
    j.stop()
    after = j.config.stat()
    j.observe(j.config.read_bytes() == saved and (after.st_mtime_ns, after.st_ino) == (before.st_mtime_ns, before.st_ino),
              'Checking availability leaves the original fast-mode.json file intact')


def catalog_auto_recovery(j):
    start_with_catalog(j, {'status': 503}, {'status': 503}, {'status': 200})
    j.wait(lambda: j.catalog_responses(), 'auto-initial-failure', seconds=5)
    j.observe_badge(0, 'auto-before')
    j.wait(lambda: len(j.catalog_responses()) >= 2, 'auto-first-retry', seconds=20)
    j.observe_badge(0, 'auto-still-out')
    j.wait_frame(lambda: any(ULTRA_BADGE in row for _, row in j.badge_rows()), 'auto-recovered-footer', seconds=35)
    j.observe_badge(2, 'auto-final-footer', ULTRA_BADGE)
    j.check(not any('bytes' in action for action in j.actions), 'Pi recovers before any keyboard input')
    j.observe_catalog([503, 503, 200])
    gets = j.catalog_gets()
    j.check(len(gets) >= 3, 'Pi starts both unattended retry attempts')
    waits = [(request['elapsedMs'] - response['elapsedMs']) / 1000
             for request, response in zip(gets[1:], j.catalog_responses())]
    j.observe(12 <= waits[0] <= 20 and 27 <= waits[1] <= 35,
              f'Unattended retry delays are {waits[0]:.3f}s and {waits[1]:.3f}s (expected about 15s and 30s)')
    j.stop()


def observe_startup_writes(j, events):
    writes = {e['path'] for e in events if e['type'] == 'file_write'}
    allowed = re.compile(r'agent/(?:models-store|settings)\.json|agent/sessions/[^/]+/[^/]+\.jsonl|tmp/jiti/[^/]+\.[cm]?js')
    unexpected = sorted(path for path in writes if not allowed.fullmatch(path))
    j.observe(bool(writes) and not unexpected, f'Observed {len(writes)} write paths, unexpected={unexpected}')
    # A randomized catalog-only slug also catches payloads co-located with normal host data.
    marker = j.env['VERIFY_CATALOG_MARKER'].encode()
    leaked = [str(path.relative_to(j.root)) for path in j.root.rglob('*')
              if path.name != 'events.jsonl' and not path.is_symlink() and path.is_file() and marker in path.read_bytes()]
    j.observe(not leaked, f'No catalog marker on disk: {leaked}')


def catalog_startup(j):
    combined = j.case == 'catalog-startup-combined'
    offline = j.case == 'catalog-startup-offline'
    override = j.case == 'catalog-startup-override'
    observed = j.case == 'catalog-startup-observed'
    foreign = j.case == 'catalog-startup-foreign'
    (j.agent / 'models.json').unlink()
    settings = json.loads((j.agent / 'settings.json').read_text())
    # Keep the plain and four-package launches free of extra extensions.
    if observed:
        settings['packages'].insert(0, str(BASE / 'startup-observer.ts'))
    if foreign:
        settings['extensions'] = [str(BASE / 'foreign-provider.ts')]
    j.save_settings({**settings, 'defaultProvider': 'openai-codex', 'defaultModel': SOL, 'tuiMode': j.mode})
    j.configure_transport('offline' if offline else 'pro-200', catalog=({'hold': True},))
    j.env['VERIFY_CATALOG_STARTUP'] = '1'
    j.env['VERIFY_CATALOG_MARKER'] = f'probe-{secrets.token_hex(16)}'
    j.env['JITI_RESPECT_TMPDIR_ENV'] = '1'
    args = ['--model', SOL] if override else []
    j.start_default(['--no-session'] if combined else args)
    j.check((b'\x1b[?1049h' in j.raw) == (j.mode == 'fullscreen'), 'Pi uses the requested screen mode')
    j.observe_badge(0, 'pending-catalog')
    j.check(BOLT.encode() not in j.raw and not j.catalog_responses(), 'No transient badge before catalog release')
    if offline or foreign:
        j.command('/fast')
        j.seen(UNAVAILABLE, 'catalog-unavailable')
        if foreign:
            j.command('Verify the replacement provider stays at Standard')
            j.seen(REPLY, 'foreign-reply')
    else:
        j.wait(lambda: j.catalog_gets(), 'catalog-get', seconds=5)
        (j.root / 'release-catalog').touch()
        j.wait_frame(lambda: j.badge_rows(), 'confirmed-badge')
        j.observe_badge(1, 'confirmed-fast')
        j.command('Check the first confirmed turn')
        j.seen(REPLY, 'confirmed-reply')
    if combined:
        j.check('Welcome to Pi' in j.view(), 'Antigravity UI is mounted')
        j.choose_command('/inline-skills status')
        j.seen('inline-skills v', 'inline-skills-ready')
        j.choose_command('/open status')
        j.wait_frame(lambda: f'defaultEditor=system|associations=0|mode={j.mode}' in ''.join(j.view().split()),
                     'opener-ready')
        j.check('file-opener|config=' in ''.join(j.view().split()), 'File Opener reports its configuration')
    j.stop()
    events = j.records(final=True)[j.ready_from:]
    observe_startup_writes(j, events)
    order = [e['type'] for e in events if e['type'] in ('terminal_start', 'session_start', 'first_bolt', 'catalog_response')
             or (e['type'] == 'fetch' and e['pathname'] == '/backend-api/codex/models')]
    expected = ['terminal_start']
    if observed:
        expected.append('session_start')
        j.observe([(e['provider'], e['model']) for e in events if e['type'] == 'session_start']
                  == [('openai-codex', SOL)], 'The session starts with the configured Codex model')
    if not (offline or foreign):
        expected.extend(['fetch', 'catalog_response', 'first_bolt'])
    j.observe(order == expected, f'Startup order: {order}, expected {expected}')
    j.observe_catalog([] if offline or foreign else [200])
    if offline:
        j.check(not any(e['type'] in ('fetch', 'blocked', 'first_bolt') for e in events),
                'Offline default startup and /fast never attempt a request or paint a badge')
    elif foreign:
        j.observe([e['model'] for e in events if e['type'] == 'foreign_provider_request'] == [SOL],
                  'The sibling provider handles the first message')
        j.observe([(e['model'], e['hasTier'], e['status']) for e in j.requests()] == [(SOL, False, 200)],
                  'The replacement provider sends one POST without service_tier')
    else:
        j.observe([(e['model'], e['tier'], e['hasTier'], e['status']) for e in j.requests()]
                  == [(SOL, 'priority', True, 200)], 'Only the first message sends a priority POST')
    sessions = list((j.agent / 'sessions').rglob('*.jsonl'))
    replies = [r['message']['stopReason'] for p in sessions
               for r in read_records(p, final=True)
               if r.get('type') == 'message' and r['message'].get('role') == 'assistant']
    if combined:
        j.observe(not sessions, '--no-session creates no session files')
    else:
        j.observe(replies == ([] if offline else ['stop']), 'Default sessions store exactly the completed replies')
    j.observe(not j.config.exists(), 'Default startup leaves fast-mode.json absent')
    j.observe(not ALERT.search(SGR.sub(b'', j.raw).decode('utf-8', 'replace')), 'No startup or first-turn errors')


def switch_to_light_theme(j):
    before = j.footer_bolt_colors()
    event_offset = len(j.records())
    j.command('/settings')
    j.seen('Type to search', 'settings-open')
    j.keys_and_settle(b'Theme', 'Filter settings to Theme')
    j.keys(ENTER, 'Open the Theme submenu')
    j.seen('Select a theme', 'theme-menu')
    for _ in range(5):
        if any(re.fullmatch(r'\s*→\s+light\s*', row) for row in j.rows()):
            break
        j.keys_and_settle(DOWN, 'Move to the next theme')
    j.check(any(re.fullmatch(r'\s*→\s+light\s*', row) for row in j.rows()), 'The light theme is highlighted')
    j.keys(ENTER, 'Apply the light theme')

    def light_theme_saved():
        try:
            settings = json.loads((j.agent / 'settings.json').read_text())
        except json.JSONDecodeError:
            # Pi can truncate the file while committing the selected theme.
            return False
        return settings.get('theme') == 'light'

    j.wait(light_theme_saved, 'theme-setting-saved', seconds=5)
    j.wait(lambda: any(re.fullmatch(r'\s*→\s+Theme\s+light\s*', row) for row in j.rows()),
           'settings-theme-light', seconds=5)
    j.keys(ESC, 'Close Settings')
    j.wait(lambda: 'Type to search' not in j.view(), 'settings-closed', seconds=5)
    j.seen(f'{BOLT * 2} ultrafast', 'theme-swapped-footer')
    after = j.footer_bolt_colors()
    j.observe(len(before) == len(after) == 2 and all(old != new for old, new in zip(before, after)),
              f'Changing theme recolors both bolts, {before!r} → {after!r}')
    j.observe_badge(2, 'theme-swapped-single-footer', f'{BOLT * 2} ultrafast')
    model_posts = [event for event in j.records()[event_offset:]
                   if event['type'] == 'fetch' and event['method'] == 'POST']
    j.observe(not model_posts, f'Switching themes through Settings sends no model request: {model_posts!r}')


def theme(j):
    j.start()
    claude = j.theme == THEMES['claude-code-ui']
    j.seen(FAST_BADGE, 'theme-cold-fast-ready')
    j.observe_badge(1, 'theme-cold-fast-footer', FAST_BADGE)
    j.set_tier('ultra', 'ultrafast')
    j.observe_badge(2, 'theme-ultrafast', f'{BOLT * 2} ultrafast')
    row = j.footer()[1]
    j.observe(re.search(rf'{re.escape(SOL)}.*{BOLT * 2}', row) is not None, 'Wide footer places the badge after the model on the same row')
    if claude:
        j.observe('thinking: low' in row, 'Claude keeps the thinking hint on the left')
        j.keys_and_settle(b'!', 'Enter Bash mode without running a command')
        j.observe('! for bash mode' in j.footer()[1], 'Claude preserves the Bash hint while the badge is active')
        j.observe_badge(2, 'claude-bash-badge')
        j.keys_and_settle(b'\x7f', 'Leave Bash mode')
    overflow = []
    for width in (48, 36):
        j.width(width)
        j.observe_badge(2, f'theme-ultrafast-{width}')
        badge_rows = j.badge_rows()
        active_model = j.footer()
        j.set_tier('off', 'default')
        j.observe_badge(0, f'theme-standard-{width}')
        standard_model = j.footer()
        if claude and badge_rows and active_model[0] >= 0 and badge_rows[0][0] > active_model[0]:
            overflow.append(width)
            j.observe(active_model[1] == standard_model[1] and badge_rows[0][0] == active_model[0] + 1,
                      f'Claude uses passive row 2 at {width} cols and leaves row 1 intact')
        j.observe(j.status is None and standard_model[0] >= 0 and active_model[0] >= 0,
                  f'Pi renders a complete footer frame at {width} cols without a TUI width crash')
        j.set_tier('ultra', 'ultrafast')
    if claude:
        j.observe(bool(overflow), 'Claude moves the badge to passive row 2 when the first row is tight')
    j.width(140)
    if not claude:
        switch_to_light_theme(j)
    j.stop()


def combined(j):
    install_collision_fixture(j.root)
    j.env['VERIFY_SKILL_MARKER'] = BODY_MARKER
    j.start()
    j.seen(FAST_BADGE, 'combined-fast-ready')
    j.set_tier('ultra', 'ultrafast')
    j.observe_badge(2, 'combined-ultra-wide')
    pick_colliding_file(j)
    j.keys(ENTER, 'Submit the guarded path')
    j.expect_reply('combined-file-reply')
    j.submit(MANUAL_DRAFT, 'combined-skill-reply')
    j.width(48)
    j.observe_badge(2, 'combined-ultra-narrow')
    j.stop()

    actual = [(e['tier'], e['status'], e['skillBodies']) for e in j.requests()]
    j.observe(actual == [('ultrafast', 200, 0), ('ultrafast', 200, 1)],
              f'Exactly two Ultrafast POSTs, no skill body for the path and one for manual mentions: {actual}')
    entries = [e for path in (j.root / 'sessions').rglob('*.jsonl') for e in read_records(path, final=True)]
    users = [e['message'] for e in entries if e.get('message', {}).get('role') == 'user']
    activations = [e['data'] for e in entries if e.get('customType') == 'inline-skills/activation']
    j.check(len(users) == 2 and j.reply_count() == 2, 'Both user turns have exactly one successful reply')
    j.observe(all(m['content'] == text or m['content'] == [{'type': 'text', 'text': text}]
                  for m, text in zip(users, [FILE_DRAFT, MANUAL_DRAFT])), 'The session stores both original drafts')
    j.observe(len(activations) == 1 and activations[0]['messageTimestamp'] == users[1]['timestamp']
              and [(s['name'], s['status']) for s in activations[0]['skills']] == [('tiny-audit', 'loaded')],
              'Only the manual message activates tiny-audit, exactly once')


JOURNEYS = {
    **dict.fromkeys(CATALOG_STARTUP, catalog_startup),
    **dict.fromkeys(COMBINED, combined),
    'offline': offline, 'stock': stock, 'nocolor': nocolor, 'duplicate': duplicate,
    'partial-settings': partial_settings, 'cli-overrides': cli_overrides,
    'invalid-settings': invalid_settings, 'standard-only': standard_only,
    'unsupported-provider': ineligible_route, 'non-oauth': ineligible_route, 'foreign-provider': ineligible_route,
    'sticky': sticky, 'fallback': fallback, 'catalog-lifecycle': catalog_lifecycle,
    'catalog-slow-picker': catalog_slow_picker, 'catalog-slow-turn': catalog_slow_turn,
    'catalog-retry-success': catalog_retry, 'catalog-retry-failure': catalog_retry,
    'catalog-auto-recovery': catalog_auto_recovery,
}


def run(case, mode, health):
    journey = Journey(case, mode, health)
    passed = False
    try:
        journey.prepare()
        journey.install_packages()
        JOURNEYS.get(case, theme)(journey)
        passed = True
    except (Exception, KeyboardInterrupt) as exc:
        (journey.evidence / 'failure.txt').write_text(traceback.format_exc())
        print(f'FAIL [{case}/{mode}] {exc}', flush=True)
        if isinstance(exc, KeyboardInterrupt):
            raise
    finally:
        blocked = [event for event in journey.records() if event['type'] == 'blocked']
        journey.observe(not blocked, f'No unexpected network access: {blocked}')
        passed = journey.finish(passed and all(a['passed'] for a in journey.assertions))
    return {'case': case, 'mode': mode, 'passed': passed, 'evidence': str(journey.evidence),
            'assertions': len(journey.assertions), 'failed': [a['assertion'] for a in journey.assertions if not a['passed']]}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--doctor', action='store_true', help='Inspect the pinned host and built plugins')
    parser.add_argument('--mode', choices=('regular', 'fullscreen', 'both'), default='both')
    parser.add_argument('--case', choices=CASES, action='append', help='Run one case; repeat to select more')
    args = parser.parse_args()
    health = doctor()
    if args.doctor:
        print(json.dumps(health, indent=2))
        return 0
    modes = ('regular', 'fullscreen') if args.mode == 'both' else (args.mode,)
    results = [run(case, mode, health) for mode in modes for case in (args.case or CASES)]
    summary = EVIDENCE / f'summary-{time.time_ns()}.json'
    write_json(summary, results)
    passed = sum(result['passed'] for result in results)
    print(f'{passed}/{len(results)} passed. Evidence: {summary}', flush=True)
    return 0 if passed == len(results) else 1


if __name__ == '__main__':
    sys.exit(main())
