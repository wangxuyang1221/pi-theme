#!/usr/bin/env -S conda run --no-capture-output -n codex-py312 python
"""Verify the installed Antigravity UI through the stock Pi terminal."""
import argparse
import json
from pathlib import Path
import re
import subprocess
import sys
import traceback

REPO = Path(__file__).resolve().parents[4]
sys.path.insert(0, str(REPO / 'test-support/terminal'))
from package_health import doctor
from pi_host_journey import context_observation, verify_pi_host
from pty_journey import PtyJourney
from write_rewrite_journey import verify_write_rewrite


PACKAGE = REPO / 'extensions/antigravity-ui'
HOST = ['node', str(REPO / 'node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js')]
PI_VERSION = json.loads((REPO / 'package.json').read_text())['devDependencies']['@earendil-works/pi-coding-agent']
MODEL = 'faux-reasoning'
BRANCH = 'cockpit'
HEADER = rf'Welcome to Pi\s+v{re.escape(PI_VERSION)}'
SHIFT_TAB = b'\x1b[Z'
EXPAND = b'\x0f'
TOGGLE_THINKING = b'\x14'


def tool(name, **arguments):
    return {'name': name, 'arguments': arguments}


def context_label(usage):
    def token_count(count):
        if count < 1000:
            return str(count)
        if count < 100000:
            return f'{count / 1000:.1f}'.removesuffix('.0') + 'k'
        return f'{int(count / 1000 + 0.5)}k'

    return (f"ctx {token_count(usage['tokens'])}/{token_count(usage['contextWindow'])}"
            f" · {int(usage['percent'] + 0.5)}%")


def verify(journey):
    root = journey.root
    workspace = root / 'workspace'
    journey.save_settings({
        'quietStartup': True, 'defaultProjectTrust': 'never', 'theme': 'antigravity-pi',
        'compaction': {'enabled': False}, 'retry': {'enabled': False}, 'cacheWarming': 'off',
    })
    journey.env['AUDIT_REASONING'] = '1'
    journey.cli = [
        *HOST, '--offline', '--no-skills', '--no-context-files', '--no-prompt-templates',
        '--tools', 'read,bash,edit,write,grep', '--session-dir', str(root / 'sessions'),
        '--provider', 'faux', '--model', MODEL, '-e', str(REPO / 'test-support/terminal/model-provider.ts'),
    ]
    subprocess.run(['git', 'init', '--initial-branch', BRANCH, str(workspace)], env=journey.env,
                   check=True, capture_output=True, timeout=10)
    package = journey.install(HOST, PACKAGE)
    theme_path = package / 'themes/antigravity-pi.json'
    theme = json.loads(theme_path.read_text())

    def tone(token):
        key = theme['colors'].get(token, token)
        return theme['vars'].get(key, key).lstrip('#')

    def observe(condition, description):
        journey.assertions.append({'assertion': description, 'passed': bool(condition)})
        if not condition:
            print(f'FAIL: {description}', flush=True)

    def line_matching(pattern):
        return next((line.rstrip() for line in journey.screen.display if re.search(pattern, line)), '')

    def colors(y, pattern):
        row = journey.screen.display[y]
        return {journey.screen.buffer[y][x].fg for x, glyph in enumerate(row) if re.fullmatch(pattern, glyph)}

    def input_row(draft):
        pattern = rf'^\s*▴\s+{re.escape(draft)}\s*$'
        return next((y for y, line in enumerate(journey.screen.display)
                     if re.search(pattern, line) and y > 0 and '─' in journey.screen.display[y - 1]), None)

    def footer():
        return line_matching(r'^\s*' + MODEL)

    def drive(data, label):
        journey.keys(data, label)
        journey.settle()
        journey.snap(label)

    def welcome(columns):
        journey.resize(columns)
        journey.snap(f'welcome-{columns}')
        if columns == 46:
            prompt = input_row('Ask anything')
            above_divider = journey.screen.display[:prompt - 1] if prompt is not None else []
            rows = [row.strip() for row in above_divider if row.strip()]
            trust_notice = ('This project is not trusted. Project .pi resources and packages are ignored. '
                            'Use /trust to save a trust decision, then restart pi.')
            observe(len(rows) >= 2 and rows[0] == f'▴ Pi v{PI_VERSION} · antigravity-ui'
                    and rows[1].startswith(f'{MODEL} · ') and rows[1].endswith(f'⎇ {BRANCH}')
                    and ' '.join(rows[2:]) in ('', trust_notice)
                    and not re.search(r'[▄▀█▌▐]', journey.view()),
                    '46 columns displays a two-line emblem-free header with model and branch')
            return

        emblem = [row for row in journey.screen.display if re.search(r'[▄▀█▌▐]', row)]
        observe(len(emblem) == 5 and re.search(HEADER, emblem[0]) and '▄▀▀▄' in emblem[0]
                and MODEL in emblem[2] and 'medium' in emblem[2]
                and 'workspace' in emblem[3] and f'⎇ {BRANCH}' in emblem[3],
                f'{columns} columns displays the five-line prism with version, model, thinking, cwd and branch')
        hints = ('/ Commands', '@ Files', '! Shell', 'shift+tab Thinking', 'ctrl+o Expand') if columns >= 80 else (
            '/ Commands', '! Shell',
        )
        observe(len(emblem) == 5 and all(hint in emblem[4] for hint in hints),
                f'{columns} columns displays the appropriate header key hints')

    journey.start(['--thinking', 'medium'])
    themes = [e['data'] for e in journey.records() if e['type'] == 'themes'][-1]
    external = [item for item in themes if item['name'] not in ('dark', 'light')]
    journey.check(external == [{'name': 'antigravity-pi', 'path': str(theme_path)}],
                  'The stock Pi theme list discovers antigravity-pi from the installed tarball')
    journey.check((b'\x1b[?1049h' in journey.raw) == (journey.mode == 'fullscreen'),
                  'The PTY uses the requested screen mode')
    for columns in (120, 64, 46):
        welcome(columns)
    journey.resize(120)

    drive(SHIFT_TAB, 'Shift+Tab cycles medium to high')
    observe(line_matching(r'^─+.*thinking ▰▰▰▰▱▱ high.*─+$') and f'⎇ {BRANCH}' in footer()
            and 'shift+tab Thinking · ctrl+o Expand' in footer(),
            'The top divider tracks real Shift+Tab changes and the footer displays identity and keys')
    drive(b'!printf shell', 'Single-bang draft')
    for prefix, badge in [('!', '! shell'), ('!!', '!! shell · no context')]:
        if prefix == '!!':
            drive(b'\x01!', 'Double-bang draft')
        y = input_row(prefix + 'printf shell')
        rows = journey.screen.display
        observe(y is not None and badge in rows[y - 1]
                and colors(y - 1, '─') == colors(y + 1, '─') == colors(y, '▴') == {tone('bashMode')}
                and 'enter Run in shell · ctrl+c Clear' in footer(),
                f'{prefix} draft shows its shell badge, amber rules and prompt, and shell footer hints')
    drive(b'\x03', 'Clear the shell draft')
    observe(not line_matching(r'^─+.*!+ shell') and 'shift+tab Thinking' in footer(),
            'Ctrl+C restores the standard cockpit and footer')

    prompt = 'Observe Antigravity transcript'
    thought = 'ANTIGRAVITY-THOUGHT'
    reply = 'ANTIGRAVITY-REPLY'
    journey.request(prompt, {'thinking': thought + ' ' + 'Measure this stream. ' * 18, 'reply': reply})
    frame = journey.view()
    observe(all(re.search(pattern, frame, re.M) for pattern in (
        rf'^\s*▴ {prompt}$', rf'^\s*✧ {thought}', rf'^\s*✦ {reply}$',
    )), 'The transcript shows the ▴ user prefix and ✧ and ✦ on the thinking and assistant paragraphs')
    drive(TOGGLE_THINKING, 'Ctrl+T collapses thinking')
    observe(line_matching(r'✧ Thinking · ctrl\+t to show') and thought not in journey.view(),
            'Ctrl+T hides thinking and reports the current binding')
    drive(TOGGLE_THINKING, 'Ctrl+T restores thinking')
    observe(thought in journey.view(), 'Ctrl+T shows the original thinking text again')

    usage_before = context_observation(journey)['usage']
    (workspace / 'context.txt').write_text('shell-context-proof ' * 1800 + '\n')
    for prefix in ('!!', '!'):
        offset = len(journey.raw)
        journey.command(prefix + 'cat context.txt; printf "CONTEXT-FINISHED\\n"')
        journey.wait(lambda: b'CONTEXT-FINISHED' in journey.raw[offset:], f'{prefix} executes real user Bash')
        journey.settle()
        observed = context_observation(journey)
        usage = observed['usage']
        journey.settle()
        journey.snap(f'{prefix} context accounting')
        observe(observed['bash'][-1]['excluded'] == (prefix == '!!') and (
            usage['tokens'] == usage_before['tokens'] if prefix == '!!'
            else usage['tokens'] > usage_before['tokens']
        ) and line_matching(r'^─+.*' + re.escape(context_label(usage)) + r'.*─+$'),
                f'{prefix} shows the same used context as Pi reports and has the expected context effect')

    # Keep transcript assertions local to the active scenarios after the large Bash output.
    before = len(journey.records())
    journey.command('/new')
    journey.wait(lambda: any(e['type'] == 'session_start' and e['data']['reason'] == 'new'
                            for e in journey.records()[before:]), 'Start a clean transcript for tool previews')
    journey.resize(140, 92)
    (workspace / 'first.txt').write_text('FIRST-READ-PROOF\n')
    (workspace / 'second.txt').write_text('SECOND-READ-PROOF\nSEARCH-NEEDLE exact-match\n')
    results = journey.request('Group two reads', {'calls': [tool('read', path='first.txt'), tool('read', path='second.txt')]})
    observe(len(results) == 2 and all(r['toolName'] == 'read' and not r['isError'] for r in results)
            and line_matching(r'^\s*▸ Read 2 files') and line_matching(r'^\s*│ .*first\.txt')
            and 'SECOND-READ-PROOF' not in journey.view(), 'Two successful reads collapse to one heading and file rail')
    result = journey.request('Search seeded text', {'calls': [tool('grep', path='second.txt', pattern='SEARCH-NEEDLE')]})[-1]
    observe(not result['isError'] and 'exact-match' in json.dumps(result['result'])
            and line_matching(r'^\s*▸ Searched\b'), 'Real grep returns the seeded line under a Searched heading')

    original = ''.join(f'original-{i:02}\n' for i in range(12))
    edited = original.replace('original-', 'edited-')
    write = journey.request('Create a proof file', {'calls': [tool('write', path='proof.txt', content=original)]})[-1]
    observe(not write['isError'] and (workspace / 'proof.txt').read_text() == original
            and line_matching(r'^\s*▸ Created\s+proof\.txt'), 'A real Write creates the file and uses the Created heading')
    edit = journey.request('Edit the proof file', {'calls': [
        tool('edit', path='proof.txt', edits=[{'oldText': original, 'newText': edited}]),
    ]})[-1]
    frame = journey.view()
    # The collapsed six lines can contain deletions only; check both backgrounds after expansion.
    observe(not edit['isError'] and (workspace / 'proof.txt').read_text() == edited
            and line_matching(r'^\s*▸ Edited\s+proof\.txt') and 'edited-11' not in frame
            and re.search(r'│ … \+\d+ lines · ctrl\+o Expand', frame),
            'A real Edit changes the file and folds its diff behind the rail and Ctrl+O hint')
    drive(EXPAND, 'Ctrl+O expands Read and Edit')
    for marker, content, token in [('-', 'original-00', 'toolErrorBg'), ('+', 'edited-00', 'toolSuccessBg')]:
        for y, row in enumerate(journey.screen.display):
            match = re.search(rf'│\s+\d+\s+{re.escape(marker)}\s+{content}', row)
            if match:
                cells = journey.screen.buffer[y]
                observe(cells[match.start()].bg == 'default' and cells[row.index(content)].bg == tone(token),
                        f'Expanded Edit {marker} row tints only the diff body after the rail')
                break
        else:
            observe(False, f'Expanded Edit shows the {marker} row and rail')
    observe('SECOND-READ-PROOF' in journey.view() and 'edited-11' in journey.view(),
            'Ctrl+O reveals both the Read body and the final Edit line')
    drive(EXPAND, 'Ctrl+O recollapses tools')

    for label, command, heading, error in [
        ('successful', 'printf BASH-PROOF', r'▸ Ran', False),
        ('failed', 'printf FAIL-PROOF; exit 7', r'✕ Failed.*· exit 7', True),
        ('timed-out', 'sleep 8', r'⊘ Timed out', True),
    ]:
        args = {'command': command}
        if command.startswith('sleep'):
            args['timeout'] = 1
        result = journey.request(f'Exercise {label} Bash', {'calls': [tool('bash', **args)]})[-1]
        observe(result['toolName'] == 'bash' and result['isError'] == error
                and line_matching(r'^\s*' + heading), f'{command} has the matching stock Bash result and themed status')

    verify_write_rewrite(journey, summary='+320 -320', expand_hint='ctrl+o Expand',
                         removed_color=tone('toolDiffRemoved'), added_color=tone('toolDiffAdded'))

    journey.stop()
    journey.start(['--thinking', 'medium'])
    journey.request('Think before rebinding', {'thinking': 'REBOUND-THINKING-PROOF', 'reply': 'REBIND-REPLY'})
    drive(TOGGLE_THINKING, 'Hide thinking before reload')
    journey.save_keybindings({'app.thinking.toggle': 'f2', 'app.tools.expand': 'f3', 'app.thinking.cycle': 'f5'})
    journey.reload()
    journey.snap('rebound hints')
    header = '\n'.join(row for row in journey.screen.display if re.search(r'[▄▀█▌▐]', row))
    observe('f5 Thinking · f3 Expand' in header and 'f5 Thinking · f3 Expand' in footer()
            and '✧ Thinking · f2 to show' in journey.view() and 'REBOUND-THINKING-PROOF' not in journey.view(),
            'Reload updates header and footer keys and the mounted hidden-thinking label')
    drive(b'\x1bOQ', 'F2 shows the hidden thinking')
    observe(line_matching(r'^\s*✧ REBOUND-THINKING-PROOF'), 'Rebound F2 restores the original thinking body')
    old_meter = line_matching(r'^─+.*thinking .*─+$')
    drive(b'\x1b[15~', 'F5 cycles thinking')
    new_meter = line_matching(r'^─+.*thinking .*─+$')
    observe(old_meter and new_meter and old_meter != new_meter, 'Rebound F5 changes the cockpit thinking meter')
    journey.stop()
    journey.save_keybindings({})
    verify_pi_host(journey, f'Welcome to Pi  v{PI_VERSION}', prompt='▴', context_marker='ctx ', interrupt_hint='esc Interrupt')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('mode', choices=('regular', 'fullscreen'))
    args = parser.parse_args()
    journey = PtyJourney(REPO, args.mode, 'antigravity-ui-cli',
                         lambda evidence, label: doctor(REPO, PACKAGE, evidence, label))
    passed = False
    try:
        verify(journey)
        passed = all(assertion['passed'] for assertion in journey.assertions)
    except BaseException:
        failure = traceback.format_exc()
        (journey.evidence / 'failure.txt').write_text(failure)
        print(failure)
    return 0 if journey.finish(passed) else 1


if __name__ == '__main__':
    sys.exit(main())
