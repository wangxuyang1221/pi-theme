#!/usr/bin/env -S conda run --no-capture-output -n codex-py312 python
"""Drive live Bash capture, editor redraw and session reconstruction on stock Pi."""

import argparse
import json
from pathlib import Path
import sys
import traceback

REPO = Path(__file__).resolve().parents[4]
sys.path.insert(0, str(REPO / 'test-support/terminal'))
from package_health import doctor
from pty_journey import PtyJourney


PROFILES = {item['name']: item['theme'] for item in json.loads((REPO / 'config/plugins.json').read_text())
            if item['theme']}
PROMPT = 'Observe verification shell'
REPLY = 'VERIFICATION-SHELL-SETTLED'
OLD = 'CAPTURE-BEFORE-ROLL'
TAIL = [f'CAPTURE-TAIL-{i}' for i in range(9)]
MIDDLE = TAIL[len(TAIL) // 2]
FINAL = 'CAPTURE-FINAL-ROW'
UI_MARKERS = {
    'codex-ui': ('>_ pi', '›'),
    'claude-code-ui': ('Claude Code v', '❯'),
    'antigravity-ui': ('Welcome to Pi', '▴'),
}


def verify(journey, package):
    root = journey.root
    workspace = root / 'workspace'
    host = ['node', str(REPO / 'node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js')]
    journey.save_settings({
        'quietStartup': True, 'defaultProjectTrust': 'never', 'theme': PROFILES[package.name],
        'compaction': {'enabled': False}, 'retry': {'enabled': False}, 'cacheWarming': 'off',
    })
    journey.cli = [
        *host, '--offline', '--no-skills', '--no-context-files', '--no-prompt-templates',
        '--session-dir', str(root / 'sessions'), '--provider', 'faux', '--model', 'faux-1', '--tools', 'bash',
        '-e', str(REPO / 'test-support/terminal/model-provider.ts'),
    ]
    journey.install(host, package)
    journey.start()
    journey.check((b'\x1b[?1049h' in journey.raw) == (journey.mode == 'fullscreen'), 'Pi enters the requested screen mode')
    title, prompt = UI_MARKERS[package.name]
    journey.wait(lambda: title in journey.view() and any(row.lstrip().startswith(prompt)
                 for row in journey.screen.display), 'the installed theme paints its welcome and editor before any input')

    tail_bytes = ('界' * 18000 + '\n' + '\n'.join(TAIL) + '\n').encode()
    (workspace / 'tail.txt').write_bytes(tail_bytes)
    (workspace / 'verification.sh').write_text(
        f"printf '%s\\n' {OLD}\n"
        "while [ ! -f release-tail ]; do sleep 0.05; done\n"
        "cat tail.txt\n"
        "while [ ! -f release-final ]; do sleep 0.05; done\n"
        f"printf '%s\\n' {FINAL}\n")
    (root / 'plan.json').write_text(json.dumps({
        'calls': [{'name': 'bash', 'arguments': {'command': 'sh verification.sh'}}], 'reply': REPLY,
    }))

    def after(offset, kind):
        return [event['data'] for event in journey.records()[offset:] if event['type'] == kind]

    def wait_frame(predicate, label):
        journey.wait(lambda: journey.raw.rfind(b'\x1b[?2026h') <= journey.raw.rfind(b'\x1b[?2026l')
                     and predicate(), label)

    def update_with(offset, marker):
        return next((event for event in after(offset, 'tool_execution_update')
                     if marker in json.dumps(event['partialResult'])), None)

    def release(name):
        (workspace / name).touch()
        journey.actions.append({'release': name})

    def toggle(expect_expanded, label):
        journey.keys(b'\x0f', label)
        wait_frame(lambda: (MIDDLE in journey.view()) == expect_expanded and TAIL[-1] in journey.view(), label)

    def card(label):
        rows = journey.screen.display
        first = next(y for y, row in enumerate(rows) if PROMPT in row)
        last = next(y for y, row in enumerate(rows) if REPLY in row)
        journey.check(first < last and any(TAIL[-1] in row for row in rows[first:last]),
                      f'{label}: identify the tool card between its user prompt and assistant reply')
        journey.snap(label)
        # Pi's Ctrl+O notification is separate from the tool card and can remain in regular scrollback.
        notices = ('Tool output: expanded', 'Tool output: collapsed')
        return [(rows[y].rstrip(), journey.snapshots[label]['styleRuns'][y])
                for y in range(first + 1, last) if rows[y].strip() and rows[y].strip() not in notices]

    offset = len(journey.records())
    journey.command(PROMPT)
    wait_frame(lambda: update_with(offset, OLD) is not None and OLD in journey.view(), 'initial partial Bash')
    release('release-tail')
    wait_frame(lambda: update_with(offset, TAIL[-1]) is not None and TAIL[-1] in journey.view()
               and OLD not in journey.view(), 'rolled capture removes the old prefix')
    tail_update = update_with(offset, TAIL[-1])
    journey.check(tail_update['partialResult']['details']['truncation']['truncated'],
                  'Pi reported truncation while Bash was still active')

    toggle(True, 'expand live partial capture')
    flow = 'composer-中文-end'
    journey.keys(b'\x1b[200~' + flow.encode() + b'\x1b[201~', 'paste a draft during Bash')
    journey.keys(b'\x01+\x05', 'edit the first character and return to end of draft')
    wait_frame(lambda: '+' + flow in journey.view(), 'live composer displays the edited draft')
    for width in (48, 100):
        journey.resize(width)
        wait_frame(lambda: '+' + flow in journey.view() and TAIL[-1] in journey.view(),
                   f'live draft and output after resizing to {width} columns')
    journey.keys(b'\x15', 'clear the draft without submitting or cancelling Bash')
    wait_frame(lambda: '+' + flow not in journey.view(), 'live draft clears')
    toggle(False, 'collapse live partial capture')

    release('release-final')
    wait_frame(lambda: REPLY in journey.view() and FINAL in journey.view()
               and after(offset, 'agent_settled'), 'settled Bash and reply')
    ends = after(offset, 'tool_execution_end')
    journey.check(len(ends) == 1 and not ends[0]['isError'] and ends[0]['toolCallId'] == tail_update['toolCallId'],
                  'The same Bash call completes successfully')
    saved = Path(ends[0]['result']['details']['fullOutputPath'])
    journey.check(saved.is_relative_to(root / 'tmp') and saved.read_bytes() ==
                  (OLD + '\n').encode() + tail_bytes + (FINAL + '\n').encode(),
                  'The saved full capture preserves every original byte in the isolated temp directory')
    toggle(True, 'expand settled capture')
    mounted = card('settled mounted card')

    before_new = len(journey.records())
    journey.command('/new')
    wait_frame(lambda: any(event['reason'] == 'new' for event in after(before_new, 'session_start'))
               and PROMPT not in journey.view(), 'new session replaces the original transcript')
    before_resume = len(journey.records())
    journey.command('/resume')
    wait_frame(lambda: 'Resume Session' in journey.view() and PROMPT in journey.view(), 'original session in the resume picker')
    journey.keys(b'\r', 'choose the original session')
    wait_frame(lambda: any(event['reason'] == 'resume' for event in after(before_resume, 'session_start'))
               and REPLY in journey.view() and FINAL in journey.view(), 'resume reconstructs the transcript')
    if MIDDLE not in journey.view():
        toggle(True, 'expand reconstructed capture')
    reconstructed = card('settled reconstructed card')
    journey.check(mounted == reconstructed, 'Mounted and reconstructed Bash cards agree in text, wrapping and cell styles')
    journey.check(saved.is_file(), 'The capture path remains usable after restoring the session')
    journey.stop()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('profile', choices=PROFILES)
    parser.add_argument('mode', choices=('regular', 'fullscreen'))
    args = parser.parse_args()
    package = REPO / 'extensions' / args.profile
    journey = PtyJourney(REPO, args.mode, f'{args.profile}-render',
                         lambda evidence, label: doctor(REPO, package, evidence, label))
    passed = False
    try:
        verify(journey, package)
        passed = True
    except BaseException:
        failure = traceback.format_exc()
        (journey.evidence / 'failure.txt').write_text(failure)
        print(failure)
    return 0 if journey.finish(passed) else 1


if __name__ == '__main__':
    sys.exit(main())
