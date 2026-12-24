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
sys.path.insert(0, str(REPO / '.cursor/skills/verify-pi-codex-ui/scripts'))
from edit_target import verify_edit_target
from live_event_records import read_records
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
HINTS = 'shift+tab Thinking · ctrl+o Expand'
HIGH_METER = '▰▰▰▰▱▱'


class AntigravityJourney(PtyJourney):
    def wait(self, predicate, label, seconds=30):
        # A synchronized redraw may deliver the usage notice and footer in separate PTY reads.
        def presented():
            return self.raw.rfind(b'\x1b[?2026h') <= self.raw.rfind(b'\x1b[?2026l') and predicate()

        return super().wait(presented, label, seconds)


def tool(name, **arguments):
    return {'name': name, 'arguments': arguments}


def context_label(usage):
    def token_count(count):
        if count < 1000:
            return str(count)
        if count < 100000:
            return f'{count / 1000:.1f}'.removesuffix('.0') + 'k'
        return f'{int(count / 1000 + 0.5)}k'

    if usage['tokens'] is None:
        return '◌ compacted · —'
    left = usage['contextWindow'] - usage['tokens']
    percent = int(100 * left / usage['contextWindow'] + 0.5)
    dial = next(glyph for threshold, glyph in [(88, '●'), (63, '◕'), (38, '◑'), (13, '◔'), (0, '○')]
                if percent >= threshold)
    return f'{dial} {percent}% · {token_count(left)}'


def verify(journey):
    root = journey.root
    workspace = root / 'workspace'
    journey.save_settings({
        'quietStartup': True, 'defaultProjectTrust': 'never', 'theme': 'antigravity-pi',
        'compaction': {'enabled': False, 'keepRecentTokens': 128}, 'retry': {'enabled': False}, 'cacheWarming': 'off',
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
        pattern = rf'^\s*> {re.escape(draft)}\s*$'
        return next((y for y, line in enumerate(journey.screen.display)
                     if re.search(pattern, line) and y > 0 and '─' in journey.screen.display[y - 1]), None)

    def footer():
        return line_matching(r'^\s*' + MODEL)

    def drive(data, label):
        journey.keys(data, label)
        journey.settle()
        journey.snap(label)

    def composer():
        rows = journey.screen.display
        bottom = next(i for i, row in reversed(list(enumerate(rows))) if row.strip().startswith(MODEL))
        first = next(i for i in range(bottom - 2, 0, -1) if rows[i].strip().startswith('> '))
        return rows[first - 1], rows[first:bottom - 1], rows[bottom - 1], rows[bottom].rstrip()

    def default_background(y):
        return all(journey.screen.buffer[y][x].bg == 'default' for x in range(journey.screen.columns))

    def verify_single_message(prompt, *, plain=False):
        rows = journey.screen.display
        prefix = '> ' if plain else '▎ > '
        y = next((i for i, row in enumerate(rows) if row.strip() == prefix + prompt), None)
        stage = 'NO_COLOR' if plain else 'Single-line Razor Strip'
        observe(y is not None, f'{stage} shows the literal {prefix}{prompt} in user history')
        if y is None:
            return
        observe(0 < y < len(rows) - 1 and all(not rows[i].strip() and default_background(i) for i in (y - 1, y + 1)),
                f'{stage} has transparent blank rows immediately above and below')
        if plain:
            # Stock Pi still applies userMessageText and Markdown bold to the literal prompt.
            observe(default_background(y), 'NO_COLOR leaves the entire user row on the default background')
        else:
            observe(strip_row(y) and colors(y, '>') == {tone('accent')},
                    'Only the content row has a full-width #232934 surface, Google Blue rail and accent >')

    def strip_row(y):
        # Stock Pi reserves one column of output padding on each side of the Markdown content.
        cells = journey.screen.buffer[y]
        return (cells[1].data == '▎' and cells[1].fg == tone('borderAccent')
                and all(cells[x].bg == tone('userBg') for x in range(1, journey.screen.columns - 1)))

    def verify_link_strips():
        settings = json.loads((root / 'agent/settings.json').read_text())
        local = workspace / 'design.md'
        local.write_text('Local design document\n')
        url = 'https://pi.dev'
        for width, href, tail, show, enabled in [
            (20, local.name, 'now', False, True),
            (35, url, 'and more text', True, True),
            (20, url, 'now', True, True),
            (20, url, 'now', False, False),
        ]:
            # Separate processes keep earlier OSC 8 targets out of the current redraw.
            journey.env['PI_HYPERLINKS'] = '1' if enabled else '0'
            journey.save_settings({**settings, 'markdown': {'showLinkUrls': show}})
            journey.start()
            journey.resize(width)
            stage = f'Link {href} at {width} columns (show={show}, clickable={enabled})'
            prompt = f'See [doc]({href}) {tail}'
            offset, before = len(journey.raw), len(journey.records())
            journey.request(prompt, {'reply': 'LINK-DONE'})
            journey.snap(stage)
            rows = journey.screen.display
            start = next((i for i, row in enumerate(rows) if row.startswith(' ▎ > See')), None)
            journey.check(start is not None and 'LINK-DONE' in journey.view(), f'{stage}: user strip and reply visible')
            end = next(i for i in range(start + 1, len(rows)) if not rows[i].strip())
            body = [row[5:].strip() for row in rows[start:end]]
            visible = f'See doc ({href}) {tail}' if show or not enabled else f'See doc {tail}'
            # A break may replace a space or split the URL, but spaces within a row are significant.
            observe(re.fullmatch(' ?'.join(map(re.escape, body)), visible)
                    and (len(body) > 1 if show or not enabled else body == [visible]),
                    f'{stage}: complete text and correct URL visibility across wrapped lines')
            observe(all(strip_row(i) and rows[i][-1] == ' ' and rows[i].startswith(' ▎ > ' if i == start else ' ▎   ')
                        for i in range(start, end)),
                    f'{stage}: each row keeps the rail, surface and both output margins')
            target = local.as_uri() if href == local.name else href
            raw = journey.raw[offset:]
            osc = re.escape(b'\x1b]8;;' + target.encode() + b'\x1b\\')
            sgr = rb'(?:\x1b\[[0-9;:]*m)*'
            linked = re.search(osc + sgr + b'doc' + sgr + re.escape(b'\x1b]8;;\x1b\\'), raw)
            observe(bool(linked) if enabled else not re.search(rb'\x1b]8;;[^\x07\x1b]', raw),
                    f'{stage}: OSC 8 around the label matches the target and terminal capability')
            requests = [e['data'] for e in journey.records()[before:] if e['type'] == 'request']
            journey.check(len(requests) == 1, f'{stage}: exactly one model request')
            session = Path(context_observation(journey)['sessionFile'])
            journey.stop()
            saved = [e['message'] for e in read_records(session, final=True) if e['type'] == 'message']
            for source, messages in [('model', requests[0]), ('session', saved)]:
                users = [m['content'] for m in messages if m['role'] == 'user']
                observe(len(users) == 1 and (users[0] == prompt or users[0] == [{'type': 'text', 'text': prompt}]),
                        f'{stage}: {source} retains the original Markdown')
        del journey.env['PI_HYPERLINKS']
        journey.save_settings(settings)

    def verify_multiline_strip():
        bullet = '- The bullet should wrap to a second row inside the blue rail'
        ordered = '1. Keep the ordered item inside the same strip through its last word'
        code = 'const x = "**literal**";'
        markdown = f'Review the strip\nKeep `userBg` readable\n\n{bullet}\n{ordered}\n\n```ts\n{code}\n```'
        (root / 'plan.json').write_text(json.dumps({'reply': 'STRIP-DONE'}))
        before = len(journey.records())
        journey.keys(b'\x1b[200~' + markdown.encode() + b'\x1b[201~\r', 'Paste and submit multiline Markdown')
        journey.wait(lambda: any(e['type'] == 'agent_settled' for e in journey.records()[before:]),
                     'Multiline Markdown settled')
        journey.settle()
        for width in (120, 48):
            if journey.screen.columns != width:
                journey.resize(width)
            stage = f'Razor Strip at {width} columns'
            journey.snap(stage)
            rows = [row.rstrip() for row in journey.screen.display]
            start = next((i for i, row in enumerate(rows) if row == ' ▎ > Review the strip'), None)
            end = next((i for i, row in enumerate(rows) if row.endswith('last word')), None)
            observe(start is not None and end is not None and start < end, f'{stage} shows the full user message')
            if start is None or end is None or start >= end:
                continue
            body = rows[start:end + 1]
            observe(all(strip_row(i) for i in range(start, end + 1)),
                    f'{stage} keeps the Google Blue rail and full #232934 width through every row')
            observe(body[1:3] == [' ▎   Keep userBg readable', ' ▎']
                    and journey.screen.buffer[start + 1][body[1].index('userBg')].fg == tone('mdCode'),
                    f'{stage} preserves inline code highlighting and the internal blank row')
            # Both list items fit on one row at 120 columns and need a continuation at 48.
            count = 1 if width == 120 else 2
            items = [row.removeprefix(' ▎').strip() for row in body[3:]]
            observe(len(items) == 2 * count and ' '.join(items[:count]) == bullet and ' '.join(items[count:]) == ordered,
                    f'{stage} retains both list markers and the complete text across {2 * count} list rows')
            fence = next((i for i, row in enumerate(rows) if row.strip() == code), None)
            observe(fence is not None and rows[fence - 1:fence + 2] == [' ```ts', '   ' + code, ' ```']
                    and all(default_background(i) for i in range(fence - 1, fence + 2)),
                    f'{stage} leaves the native Markdown fence and literal punctuation outside the strip')
        journey.resize(120)

    def verify_yield(usage):
        top, _, lower, full_footer = composer()
        label = context_label(usage)
        identity = full_footer.removesuffix(HINTS).rstrip()
        journey.check(re.fullmatch(rf'─+ thinking {HIGH_METER} high ─+', top)
                      and re.fullmatch(rf'─+ {re.escape(label)} ─+', lower)
                      and full_footer.endswith(HINTS) and f'workspace ⎇ {BRANCH}' in identity,
                      'The idle cockpit shows full thinking, context left, model, path, branch and keys')
        drive(b'abc', 'Short draft')
        short_top, draft, short_lower, short_footer = composer()
        y = input_row('abc')
        observe(y is not None and colors(y, '>') == {tone('accent')},
                'A regular draft keeps the blue accent > prompt')
        observe((short_top, short_lower, short_footer) == (top, lower, full_footer),
                'A short draft keeps both full labels and the complete footer')
        # Count the trailing software cursor as one cell beyond the ASCII draft.
        start = draft[0].index('abc')
        length = 3
        for name, column in [('thinking', top.index('thinking')), ('context', lower.index(label))]:
            for gap in (4, 3):
                target = column - start - 1 - gap
                drive(b'x' * (target - length), f'{name} gap {gap}')
                length = target
                current, draft, horizon, keys = composer()
                compact_top = name == 'context' or gap == 3
                compact_lower = name == 'context' and gap == 3
                observe(len(draft) == 1 and draft[0].strip() == '> abc' + 'x' * (length - 3)
                        and (re.fullmatch(rf'─+ {HIGH_METER} ─+', current) if compact_top else current == top)
                        and (re.fullmatch(rf'─+ {label[0]} ─+', horizon) if compact_lower else horizon == lower)
                        and keys == identity,
                        f'At a {gap}-cell cursor gap to {name}, each divider yields independently and footer identity stays fixed')
        drive(b'x' * 24, 'Soft wrap restores lower label and keys')
        current, draft, horizon, keys = composer()
        observe(len(draft) == 2 and ''.join(row.strip() for row in draft) == '> abc' + 'x' * (length - 3 + 24)
                and re.fullmatch(rf'─+ {HIGH_METER} ─+', current) and horizon == lower and keys == full_footer,
                'A soft wrap keeps the first line crowded but restores the full context and footer on the short last line')
        drive(b'\x03', 'Clear wrapped draft')

    def verify_horizon(usage, stage, *, shell=False):
        lower = composer()[2]
        label = context_label(usage)
        width = journey.screen.columns
        lit = int(width * (1 - usage['percent'] / 100) + 0.5)
        y = journey.screen.display.index(lower)
        cells = journey.screen.buffer[y]
        observe(re.fullmatch(rf'─+━─+ {re.escape(label)} ─+', lower) and lower.index('━') == lit - 1
                and all(cells[x].fg != tone('borderMuted') for x in range(lit))
                and all(cells[x].fg == tone('borderMuted') for x in range(lit, width) if lower[x] == '─')
                and (all(cells[x].fg == tone('bashMode') for x in range(lit)) if shell
                     else cells[lit - 1].fg != cells[lit - 2].fg),
                f'{stage} shows {label} with a highlighted horizon boundary and muted remainder')

    def verify_crowded_context(usage, stage):
        label = context_label(usage)
        short = label.partition(' · ')[0] if usage['tokens'] is not None else '◌'
        identity = composer()[3].removesuffix(HINTS).rstrip()
        drive(b'x' * 110, f'{stage} crowded draft')
        top, draft, lower, keys = composer()
        rule = '╌' if short == '◌' else '[─━]'
        observe(len(draft) == 1 and draft[0].strip() == '> ' + 'x' * 110
                and re.fullmatch(rf'─+ {HIGH_METER} ─+', top)
                and re.fullmatch(rf'{rule}+ {re.escape(short)} {rule}+', lower) and keys == identity,
                f'{stage} keeps {short} and the same footer identity when the last line crowds the readout')
        drive(b'\x03', f'Clear {stage} draft')
        observe(label in composer()[2] and footer().endswith(HINTS), f'{stage} restores the full readout and hints')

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

    verify_link_strips()
    journey.start(['--thinking', 'medium'])
    themes = [e['data'] for e in journey.records() if e['type'] == 'themes'][-1]
    external = [item for item in themes if item['name'] not in ('dark', 'light')]
    journey.check(external == [{'name': 'antigravity-pi', 'path': str(theme_path)}],
                  'The stock Pi theme list discovers antigravity-pi from the installed tarball')
    observe(theme['colors']['userMessageBg'] == '' and tone('userBg') == '232934' and tone('borderAccent') == '4285f4',
            'The installed theme separates transparent message padding from the #232934 strip and Google Blue rail')
    journey.check((b'\x1b[?1049h' in journey.raw) == (journey.mode == 'fullscreen'),
                  'The PTY uses the requested screen mode')
    for columns in (120, 64, 46):
        welcome(columns)
    journey.resize(120)

    drive(SHIFT_TAB, 'Shift+Tab cycles medium to high')
    observe(line_matching(r'^─+.*thinking ▰▰▰▰▱▱ high.*─+$') and f'⎇ {BRANCH}' in footer()
            and HINTS in footer(),
            'The top divider tracks real Shift+Tab changes and the footer displays identity and keys')
    empty_usage = context_observation(journey)['usage']
    journey.settle()
    journey.snap('Idle cockpit')
    verify_yield(empty_usage)
    drive(b'!printf shell', 'Single-bang draft')
    for prefix, badge in [('!', '! shell'), ('!!', '!! shell · no context')]:
        if prefix == '!!':
            drive(b'\x01!', 'Double-bang draft')
        y = input_row(prefix + 'printf shell')
        rows = journey.screen.display
        observe(y is not None and badge in rows[y - 1]
                and colors(y - 1, '─') == colors(y + 1, '─') == colors(y, '>') == {tone('bashMode')}
                and 'enter Run in shell · ctrl+c Clear' in footer(),
                f'{prefix} draft shows its shell badge, amber rules and > prompt, and shell footer hints')
    drive(b'\x03', 'Clear the shell draft')
    observe(not line_matching(r'^─+.*!+ shell') and 'shift+tab Thinking' in footer(),
            'Ctrl+C restores the standard cockpit and footer')

    prompt = 'Observe Antigravity transcript'
    thought = 'ANTIGRAVITY-THOUGHT'
    reply = 'ANTIGRAVITY-REPLY'
    journey.request(prompt, {'thinking': thought + ' ' + 'Measure this stream. ' * 18, 'reply': reply})
    verify_single_message(prompt)
    frame = journey.view()
    observe(re.search(rf'^\s*✧ {thought}', frame, re.M) and re.search(rf'^\s*✦ {reply}$', frame, re.M),
            'The transcript keeps ✧ on thinking and ✦ on assistant paragraphs')
    drive(TOGGLE_THINKING, 'Ctrl+T collapses thinking')
    observe(line_matching(r'✧ Thinking · ctrl\+t to show') and thought not in journey.view(),
            'Ctrl+T hides thinking and reports the current binding')
    drive(TOGGLE_THINKING, 'Ctrl+T restores thinking')
    observe(thought in journey.view(), 'Ctrl+T shows the original thinking text again')
    verify_multiline_strip()

    usage_before = context_observation(journey)['usage']
    journey.settle()
    journey.snap('Before Bash context accounting')
    observe(context_label(usage_before) in composer()[2], 'The pre-Bash readout matches the host context left')
    # Each included Bash result adds about 12k tokens to the 128k offline model.
    payload = 'shell-context-proof ' * 2400
    for step in range(11):
        prefix = '!!' if step == 0 else '!'
        # Fullscreen can reuse unchanged rows without re-emitting their bytes.
        marker = f'CONTEXT-FINISHED-{step:02}'
        (workspace / 'context.txt').write_text(f'{payload}\n{marker}\n')
        journey.command(prefix + 'cat context.txt')
        journey.wait(lambda: marker in journey.view(), f'{prefix} executes real user Bash {step}')
        journey.settle()
        observed = context_observation(journey)
        usage = observed['usage']
        journey.settle()
        journey.snap(f'{prefix} context accounting {step}')
        observe(len(observed['bash']) == step + 1 and observed['bash'][-1]['length'] >= len(payload)
                and observed['bash'][-1]['excluded'] == (prefix == '!!') and (
            usage['tokens'] == usage_before['tokens'] if prefix == '!!'
            else usage['tokens'] > usage_before['tokens']
        ) and context_label(usage) in composer()[2],
                f'{prefix} Bash {step} reports {context_label(usage)} and matches Pi inclusion and token accounting')
        usage_before = usage
        if step in (2, 5, 8, 10):
            verify_horizon(usage, f'Bash result {step}')
        if step == 5:
            drive(b'!echo', 'Shell horizon at partial usage')
            verify_horizon(usage, 'Amber shell', shell=True)
            drive(b'\x03', 'Clear partial-usage shell draft')
        if step in (8, 10):
            left = 100 - usage['percent']
            journey.check(10 < left <= 30 if step == 8 else 0 < left <= 10,
                          f'Bash result {step} reaches the expected low or critical context range')
            verify_crowded_context(usage, 'Low context' if step == 8 else 'Critical context')

    session = observed['sessionFile']
    journey.stop()
    journey.env['NO_COLOR'] = '1'
    journey.start(['--session', session])
    journey.resize(120)
    journey.snap('NO_COLOR horizon')
    top, draft, lower, _ = composer()
    # The host inverts the cell under the software cursor, including the initial placeholder letter.
    raw = journey.raw.replace(b'\x1b[7mA\x1b[27m', b'A')
    observe(top.encode() in raw and draft[0].strip().startswith('> Ask anything') and draft[0].rstrip().encode() in raw
            and colors(journey.screen.display.index(draft[0]), '.') == {'default'},
            'NO_COLOR keeps the top divider and > input free of SGR apart from the stock cursor')
    lit = int(journey.screen.columns * (1 - usage['percent'] / 100) + 0.5)
    observe(re.fullmatch(rf'━{{{lit}}}─+ {re.escape(context_label(usage))} ─+', lower)
            and lower.encode() in journey.raw and colors(journey.screen.display.index(lower), '.') == {'default'},
            'NO_COLOR uses thick and thin strokes at the same boundary with an uninterrupted SGR-free readout')
    plain_prompt = 'NO_COLOR history proof'
    journey.request(plain_prompt, {'reply': 'PLAIN-DONE'})
    verify_single_message(plain_prompt, plain=True)
    journey.stop()
    del journey.env['NO_COLOR']
    journey.start(['--session', session])
    journey.resize(120)
    journey.command('/compact')
    journey.wait(lambda: 'Compacted from' in journey.view(), 'Native context compaction')
    compacted = context_observation(journey)['usage']
    journey.settle()
    journey.snap('Unknown usage after compaction')
    observe(compacted['tokens'] is None and re.fullmatch(r'╌+ ◌ compacted · — ╌+', composer()[2]),
            'Unknown usage after /compact displays a dashed horizon and no numeric estimate')
    verify_crowded_context(compacted, 'Compacted context')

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
    verify_edit_target(journey, r'^\s*▸ Edited\s+{}\s+\+1 -1')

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
    verify_pi_host(journey, f'Welcome to Pi  v{PI_VERSION}', prompt='>', context_marker='% · ', interrupt_hint='esc Interrupt')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('mode', choices=('regular', 'fullscreen'))
    args = parser.parse_args()
    journey = AntigravityJourney(REPO, args.mode, 'antigravity-ui-cli',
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
