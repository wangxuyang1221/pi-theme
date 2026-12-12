#!/usr/bin/env -S conda run --no-capture-output -n codex-py312 python
"""Exercise real Pi MCP requests, themed codemode and HTML export in each installed UI."""

import argparse
from base64 import b64decode
from html import unescape
import json
from pathlib import Path
import re
import shutil
import sys
import traceback

BASE = Path(__file__).resolve().parent
REPO = BASE.parents[3]
sys.path.insert(0, str(REPO / 'test-support/terminal'))
from package_health import doctor
from pty_journey import PtyJourney


FIXTURE_URI = 'proof://guide/reference?client_secret=FIXTURE-URI-VALUE&v=1'
FIXTURE_SECRET = 'FIXTURE-ARGUMENT-VALUE'
PROFILES = {
    'codex-ui': {
        'theme': 'codex-pi', 'connector': '  └ ', 'selector': '›',
        'mcp': r'• {status} proof/report', 'script': '• Codemode · Script completed',
        'inspector': 'Codemode inspector', 'border': r'┌─+┐', 'overlay': '333336', 'diff_add': '213a2b',
        'discovery': ('└ List MCP resources', '└ List MCP templates', '└ Read proof:', '└ Search tools'),
    },
    'claude-code-ui': {
        'theme': 'claude-code', 'connector': '  ⎿  ', 'selector': '❯',
        'mcp': r'● proof/report\(.*\) · {status}', 'script': '● Code Mode · Script completed',
        'inspector': 'Code Mode inspector', 'border': r'╭─+╮', 'overlay': '313136', 'diff_add': '243d2d',
        'discovery': ('● ListMcpResources(', '● ListMcpTemplates(', '● ReadMcpResource(', '● ToolSearch('),
    },
    'antigravity-ui': {
        'theme': 'antigravity-pi', 'connector': '  │ ', 'selector': '▸',
        'mcp': r'{marker} {status}\s+proof/report', 'script': '▸ Script completed',
        'inspector': 'Codemode inspector', 'border': r'╭─+╮', 'overlay': '1a1f27', 'diff_add': '163128',
        'discovery': ('▸ Listed resources', '▸ Listed resource templates', '▸ Read resource', '▸ Searched tools'),
        'running_discovery': '▸ Listing resources', 'tree_markers': ('  │ ', '▸', '✕'),
        'nested': ('▸ Searched', '▸ Found', '▸ Listed', 'Write-Output', '▸ Listed resources'),
        'stopped_child': r'⊘ bash sleep 6\s+· (?:Cancelled|Interrupted|Timed out)',
    },
}


def tool(name, **arguments):
    return {'name': name, 'arguments': arguments}


def html_text(value):
    return unescape(re.sub(r'<[^>]+>', '', value))


def verify_html(path, direct, script, skin):
    match = re.search(r'<script id="session-data" type="application/json">([^<]+)</script>', path.read_text())
    assert match, 'Pi HTML export contains its embedded session data'
    rows = json.loads(b64decode(match[1]))['renderedTools']
    for call_id, label, expected in (
        (direct, 'proof/report', 'PREVIEW-ROW-7'),
        (script, skin['script'].split(' · ')[0], 'SCRIPT-OUTPUT-PROOF'),
    ):
        row = rows[call_id]
        call_html = html_text(row['callHtml'])
        collapsed = html_text(row['resultHtmlCollapsed'])
        expanded = html_text(row['resultHtmlExpanded'])
        assert label.removeprefix('• ').removeprefix('● ') in call_html, (call_id, call_html)
        assert not re.search(r'\b(?:Calling|Running|Preparing)\b', call_html), (call_id, call_html)
        assert not re.search(r'\b(?:Calling|Running|Preparing)\b', collapsed + expanded), (call_id, collapsed, expanded)
        assert expanded.count(expected) == 1, (call_id, expanded)
        assert 'FIXTURE-URI-VALUE' not in call_html + collapsed + expanded, (call_id, call_html, collapsed, expanded)
        assert FIXTURE_SECRET not in call_html + collapsed + expanded, (call_id, call_html, collapsed, expanded)
    row = rows[script]
    assert 'SCRIPT-OUTPUT-PROOF' not in html_text(row['callHtml']), row['callHtml']
    assert html_text(row['resultHtmlCollapsed']).count('SCRIPT-OUTPUT-PROOF') == 1, row['resultHtmlCollapsed']


def needs_powershell_fixture(platform, path):
    # Pi 1.10.0 rejects native PowerShell outside Windows, even when pwsh is on PATH.
    return platform != 'win32' or not any(
        shutil.which(name, path=path) for name in ('pwsh.exe', 'powershell.exe')
    )


def verify(journey, profile, no_color, pending_timeout):
    skin = PROFILES[profile]
    is_codex = profile == 'codex-ui'
    is_antigravity = profile == 'antigravity-ui'
    workspace = journey.root / 'workspace'
    package = REPO / 'extensions' / profile
    host = ['node', str(REPO / 'node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js')]
    journey.save_settings({
        'quietStartup': True, 'defaultProjectTrust': 'never', 'theme': skin['theme'],
        'compaction': {'enabled': False}, 'retry': {'enabled': False}, 'cacheWarming': 'off',
    })
    if no_color:
        journey.env['NO_COLOR'] = '1'
    if needs_powershell_fixture(sys.platform, journey.env['PATH']):
        journey.env['VERIFY_FAUX_POWERSHELL'] = '1'
    journey.cli = [
        *host, '--offline', '--no-skills', '--no-context-files', '--no-prompt-templates',
        '--session-dir', str(journey.root / 'sessions'), '--provider', 'faux', '--model', 'remote-proof',
        '--tools', '+codemode,+grep,+find,+ls,+powershell', '-e', str(BASE / 'remote-provider.ts'),
    ]
    journey.install(host, package)
    journey.start()
    journey.check((b'\x1b[?1049h' in journey.raw) == (journey.mode == 'fullscreen'),
                  'Remote journey uses the requested terminal screen mode')
    journey.resize(140, 95)
    (workspace / 'example.txt').write_text('NESTED-SEARCH-NEEDLE\n')
    (workspace / 'diff.txt').write_text('DIFF-PROOF-BEFORE\n')

    def start_turn(label, calls, *, pending=None):
        plan = {'calls': calls, 'reply': f'DONE-{label}'}
        if pending:
            plan['pending'] = pending
        (journey.root / 'plan.json').write_text(json.dumps(plan))
        journey.actions.append({'seed': plan, 'label': label})
        before = len(journey.records())
        journey.command(label)
        return before

    def wait_frame(predicate, label, seconds=30):
        # A large synchronized redraw can span several PTY reads.
        def presented():
            return journey.raw.rfind(b'\x1b[?2026h') <= journey.raw.rfind(b'\x1b[?2026l') and predicate()

        journey.wait(presented, label, seconds=seconds)

    def end_turn(label, before, seconds=30):
        done = f'DONE-{label}'
        wait_frame(lambda: done in journey.view() and any(
            event['type'] == 'agent_settled' and event['data']['requestLabel'] == done
            for event in journey.records()[before:]
        ), f'{label} settled', seconds=seconds)
        journey.settle()
        journey.snap(label)
        return [event['data'] for event in journey.records()[before:] if event['type'] == 'tool_execution_end']

    def turn(label, calls):
        return end_turn(label, start_turn(label, calls))

    def section(label):
        # A blocked pending call has a prompt but no final reply yet.
        before_reply = journey.view().partition(f'DONE-{label}')[0]
        return before_reply.rpartition(label)[2]

    def mcp_status(status, frame):
        marker = {'Failed': '✕', 'Timed out': '⊘'}.get(status, '▸')
        pattern = skin['mcp'].format(status=status, marker=marker)
        journey.check(re.search(pattern, frame), f'The theme renders the {status} direct MCP heading')

    def colors_on(text):
        for y, row in enumerate(journey.screen.display):
            if text in row:
                left = row.index(text)
                return {journey.screen.buffer[y][x].fg for x in range(left, left + len(text)) if not row[x].isspace()}
        return set()

    def toggle(label):
        journey.keys(b'\x0f', label)
        journey.settle()
        journey.snap(label)

    def tab_label(name):
        return f'▸ {name}' if is_antigravity else f'[{name}]'

    def inspect(label):
        journey.command('/inspect')
        wait_frame(lambda: skin['inspector'] in journey.view() and tab_label('Calls') in journey.view(), label)

    def export(filename):
        journey.command(f'/export {filename}')
        path = workspace / filename
        journey.wait(lambda: path.is_file() and f'Session exported to: {filename}' in journey.view(), f'export {filename}')
        return path

    preview_label = 'REMOTE-PREVIEW'
    before = start_turn(preview_label, [tool('mcp__proof__report', scenario='preview', apiKey=FIXTURE_SECRET, max_tokens=17)])
    wait_frame(lambda: 'REPORT-PROGRESS' in journey.view() and any(
        event['type'] == 'tool_execution_update' and 'REPORT-PROGRESS' in json.dumps(event['data'])
        for event in journey.records()[before:]
    ), 'remote progress painted and reported by Pi')
    mcp_status('Calling' if is_codex or is_antigravity else 'Running', journey.view())
    if is_antigravity and no_color:
        def colorless_working():
            for y, line in enumerate(journey.screen.display):
                match = re.match(r'^ (━+─+|─+[━─]+)  Working · ', line)
                if match:
                    return {journey.screen.buffer[y][x].fg for x in range(*match.span(1))} == {'default'}
            return False

        wait_frame(colorless_working, 'Colorless Working displays a foreground-free weight sweep')
    journey.check(FIXTURE_SECRET not in journey.view(), 'Pending MCP arguments are redacted')
    (workspace / 'release-report').touch()
    [direct] = end_turn(preview_label, before)
    journey.check(not direct['isError'] and FIXTURE_SECRET in json.dumps(direct['result']),
                  'Real MCP server receives the original argument; redaction belongs to the display')
    collapsed = section(preview_label)
    mcp_status('Called' if is_codex or is_antigravity else 'Completed', collapsed)
    rows = collapsed.splitlines()
    first = next((i for i, row in enumerate(rows) if skin['connector'] in row and '{' in row), -1)
    hint = next((i for i, row in enumerate(rows) if 'more lines (ctrl+o to expand)' in row), -1)
    journey.check(first >= 0 and hint - first == 5 and 'PREVIEW-ROW-1' in collapsed and 'PREVIEW-ROW-7' not in collapsed,
                  f'Collapsed MCP shows five visual rows before the expansion hint: first={first}, hint={hint}')
    toggle('expanded direct MCP')
    expanded = section(preview_label)
    journey.check(all(text in expanded for text in ('Arguments', 'Output', 'PREVIEW-ROW-7', 'max_tokens', '17', 'proof://guide/reference')),
                  'Expanded MCP shows arguments and formatted JSON through row seven')
    journey.check(FIXTURE_SECRET not in expanded and 'FIXTURE-URI-VALUE' not in expanded and '[redacted]' in expanded.lower(),
                  'Expanded MCP redacts argument and URI credentials')
    json_colors = colors_on('"row7": "PREVIEW-ROW-7')
    journey.check(json_colors == {'default'} if no_color else len(json_colors) >= 2,
                  f'Expanded JSON has the expected terminal foregrounds: {sorted(json_colors)}')
    toggle('collapse direct MCP')

    [failure] = turn('REMOTE-FAILURE', [tool('mcp__proof__report', scenario='failure')])
    journey.check(failure['isError'] and 'FIXTURE-MCP-FAILURE' in journey.view(), 'Real MCP error reaches its tool card')
    mcp_status('Failed', section('REMOTE-FAILURE'))
    [timeout] = turn('REMOTE-TIMEOUT', [tool('mcp__proof__report', scenario='timeout')])
    journey.check(timeout['isError'] and 'timed out' in json.dumps(timeout['result']).lower(),
                  'The built-in MCP request deadline fires')
    mcp_status('Timed out', section('REMOTE-TIMEOUT'))

    before = start_turn('REMOTE-RESOURCES', [tool('list_mcp_resources', server='proof')])
    running = skin.get('running_discovery', '• Exploring' if is_codex else '● ListMcpResources(proof) · Running')
    wait_frame(lambda: running in journey.view(), 'running discovery heading')
    (workspace / 'release-resources').touch()
    [listing] = end_turn('REMOTE-RESOURCES', before)
    journey.check(not listing['isError'] and skin['discovery'][0] in section('REMOTE-RESOURCES'),
                  'Pi lists its MCP resource under the themed heading')
    turn('REMOTE-DISCOVERY', [
        tool('list_mcp_resource_templates', server='proof'), tool('read_mcp_resource', server='proof', uri=FIXTURE_URI),
        tool('tool_search', query='deferred_marker'), tool('verify_passthrough'),
    ])
    discovery = section('REMOTE-DISCOVERY')
    journey.check(all(name in discovery for name in skin['discovery'][1:]) and 'FIXTURE-RESOURCE-BODY' in discovery
                  and 'Loaded 1 tool · proof/deferred_marker' in discovery
                  and 'EXTENSION-OWNS-THIS-HEADER' in discovery, 'Discovery, resource reads and the unrelated tool use their own renderers')
    if is_codex:
        journey.check(discovery.count('• Explored') == 3, 'Each Codex discovery tool has a settled Explored heading')
    elif not is_antigravity:
        journey.check(discovery.count('· Completed') == 3, 'Each Claude discovery tool has a settled Completed heading')
    toggle('expanded discovery')
    expanded = journey.view()
    journey.check(all(text in expanded for text in ('proof://guide/{topic}', 'deferred_marker', 'FIXTURE-RESOURCE-BODY'))
                  and 'FIXTURE-URI-VALUE' not in expanded, 'Expanded discovery lists sanitized resource and tool identities')
    toggle('collapse discovery')

    script = '\n'.join([
        'const selector = "NESTED-SEARCH-NEEDLE";',
        'await tools.grep({pattern: selector, path: "example.txt"});',
        'await tools.edit({path: "diff.txt", edits: [{oldText: "DIFF-PROOF-BEFORE", newText: "DIFF-PROOF-AFTER"}]});',
        'await Promise.allSettled([tools.mcp__proof__report({scenario: "failure"})]);',
        'await tools.find({pattern: "*.txt", path: "."});',
        'await tools.ls({path: "."});',
        'await tools.powershell({command: "Write-Output NESTED-POWERSHELL-BODY"});',
        'await tools.mcp__proof__report({scenario: "nested"});',
        'await tools.list_mcp_resources({server: "proof"});',
        'await models.classify({provider: "faux", id: "cost-proof"},',
        '  {state: {}, questions: {ok: {type: "bool", instructions: "Verify the fixture.",',
        '    criteria: {true: "Available", false: "Unavailable"}}}});',
        'text("SCRIPT-OUTPUT-PROOF");',
    ])
    results = turn('REMOTE-CODEMODE', [tool('codemode', code=script)])
    [parent] = [result for result in results if result['toolName'] == 'codemode']
    children = {result['toolName'] for result in results if result.get('parentToolCallId') == parent['toolCallId']}
    journey.check(not parent['isError'] and children == {
        'grep', 'edit', 'find', 'ls', 'powershell', 'mcp__proof__report', 'list_mcp_resources',
    }, f'Pi executes every nested child and settles the parent: {sorted(children)}')
    journey.check((workspace / 'diff.txt').read_text() == 'DIFF-PROOF-AFTER\n', 'Nested Edit changes the actual fixture file')
    model_calls = [call for call in parent['result']['details']['calls'] if call['name'] == 'models.classify']
    journey.check(len(model_calls) == 1 and model_calls[0]['status'] == 'ok' and model_calls[0]['cost'] == 0.0018,
                  'Pi records the fixture classifier and its cost as a nested model call')
    script_frame = section('REMOTE-CODEMODE')
    markers = skin.get('tree_markers', ('  ├ ', '✓', '✗') if is_codex else ('  ⎿  ', '     ● ', '· Failed'))
    script_title = skin['script'].removeprefix('▸ ')
    journey.check(script_title in script_frame and all(item in script_frame for item in markers) and '1 failed' in script_frame,
                  'The themed tree distinguishes successful and failed children under a successful parent')
    toggle('expanded nested calls')
    tree = section('REMOTE-CODEMODE')
    nested_headings = (
        ('└ Search NESTED-SEARCH-NEEDLE in example.txt', '└ Search *.txt in .', '└ List .',
         '• Ran Write-Output', '└ List MCP resources (proof)')
        if is_codex else
        ('● Search(pattern:', '● Glob(pattern:', '● List(.)', '● PowerShell(Write-Output',
         '● ListMcpResources(proof) · Completed')
    )
    nested_results = ('example.txt:1: NESTED-SEARCH-NEEDLE', 'NESTED-POWERSHELL-BODY', 'NESTED-MCP-OK',
                      '1 resource', 'SCRIPT-OUTPUT-PROOF')
    journey.check(all(text in tree for text in (*skin.get('nested', nested_headings), *nested_results)),
                  'The expanded tree uses themed headings and real results for exploration, PowerShell, MCP and resources')
    model_prefix = r'└ Model ' if is_codex else '' if is_antigravity else 'Model '
    journey.check(re.search(rf'{model_prefix}models\.classify[^\n]*\$0\.0018', tree),
                  'The last child row shows the nested classifier and its recorded cost')
    toggle('collapse nested calls')

    inspect('calls inspector')
    frame = journey.view()
    journey.check(re.search(skin['border'], frame) and f"{skin['selector']} grep" in frame,
                  'Inspector draws the profile border and shows the selected call')
    journey.keys(b'\x1b[B', 'select the nested Edit')
    diff_line = re.compile(r'\+ *DIFF-PROOF-AFTER')
    wait_frame(lambda: f"{skin['selector']} edit" in journey.view() and diff_line.search(journey.view()),
               'inspector shows the nested diff')
    y, row = next((y, row) for y, row in enumerate(journey.screen.display) if diff_line.search(row) and '│' in row)
    right = row.rindex('│')
    cells = journey.screen.buffer[y]
    if is_antigravity or not no_color:
        diff_background = 'default' if no_color else skin['diff_add']
        journey.check(cells[row.index('DIFF-PROOF-AFTER')].bg == diff_background,
                      'The added diff text has the expected inspector background')
    background = 'default' if no_color else skin['overlay']
    journey.check(cells[right - 1].bg == cells[right].bg == background,
                  'Inspector restores the surface behind padding and border after the diff')
    journey.keys(b'\t', 'show Script tab')
    wait_frame(lambda: tab_label('Script') in journey.view() and 'const selector =' in journey.view(), 'script inspector')
    js_colors = colors_on('const selector = "NESTED-SEARCH-NEEDLE"')
    journey.check(js_colors == {'default'} if no_color else len(js_colors) >= 2,
                  f'Inspector JavaScript has the expected terminal foregrounds: {sorted(js_colors)}')
    journey.keys(b'\t', 'show Output tab')
    wait_frame(lambda: tab_label('Output') in journey.view() and 'SCRIPT-OUTPUT-PROOF' in journey.view(), 'output inspector')
    journey.keys(b'\x1b', 'close inspector')
    journey.wait(lambda: skin['inspector'] not in journey.view(), 'closed inspector')
    active_export = export('active.html')
    verify_html(active_export, direct['toolCallId'], parent['toolCallId'], skin)
    journey.check(True, 'Pi HTML export separates call and final result and renders the active script output once')

    journey.command('/verify-branch cut')
    journey.wait(lambda: 'BRANCH-CUT' in journey.view(), 'left the codemode branch')
    export('other-branch.html')
    journey.command('/inspect')
    journey.wait(lambda: 'No codemode execution on this branch' in journey.view(), 'export leaves the other branch inspector empty')
    journey.command('/verify-branch back')
    journey.wait(lambda: 'BRANCH-BACK' in journey.view(), 'returned to the codemode branch')
    inspect('history inspector')
    journey.wait(lambda: 'Raw result unavailable' in journey.view(), 'branch return displays metadata without fabricated raw data')
    journey.keys(b'\x1b', 'close history inspector')
    journey.wait(lambda: skin['inspector'] not in journey.view(), 'closed history inspector')
    timed_script = '// @options: {"timeout_ms":700}\nawait tools.bash({command: "sleep 6"});'
    results = turn('REMOTE-NESTED-STOP', [tool('codemode', code=timed_script)])
    stopped = section('REMOTE-NESTED-STOP')
    [timed_parent] = [result for result in results if result['toolName'] == 'codemode']
    journey.check(timed_parent['isError'] and any(call['name'] == 'bash' and call['status'] == 'cancelled'
                  for call in timed_parent['result']['details']['calls']), 'Pi records the child as cancelled on a script deadline')
    child_marker = '⊘' if is_codex else '●'
    child_status = skin.get('stopped_child', rf'{child_marker} bash sleep 6 · (?:Cancelled|Interrupted|Timed out)')
    journey.stop()
    journey.start(['--continue'])
    inspect('restarted session inspector')
    wait_frame(lambda: 'Raw result unavailable' in journey.view(), 'restarted inspector restores saved metadata only')
    resumed = journey.view()
    journey.keys(b'\x1b', 'close restarted inspector')
    journey.wait(lambda: skin['inspector'] not in journey.view(), 'closed restarted inspector')
    journey.check('1 call · 1 cancelled' in stopped and re.search(child_status, stopped) and 'Status: cancelled' in resumed,
                  'The tool tree and restarted inspector show the cancelled child once')
    if is_antigravity:
        heading = next((line.strip() for line in script_frame.splitlines() if script_title in line), '')
        journey.check(heading.startswith(skin['script']),
                      f'A successful script with a failed child still uses the completion marker: {heading!r}')

    def starts_since(before):
        return [event['data'] for event in journey.records()[before:] if event['type'] == 'tool_execution_start']

    def pending_turn(label, code, names):
        before = start_turn(label, [tool('codemode', code=code)], pending=[name.split('__')[0] for name in names])
        count = len(names)
        summary = f"{count} {'call' if count == 1 else 'calls'} · {count} running"
        wait_frame(lambda: summary in section(label) and all(name in section(label) for name in names),
                   f'{label} waiting for registration', seconds=10)
        [start] = starts_since(before)
        events = journey.records()[before:]
        journey.check(any(event['type'] == 'codemode_reach' and event['data'] == {'id': start['toolCallId'], 'tools': []}
                          for event in events), f'{label} declares no tools for eager registration')
        updates = [event['data'] for event in events if event['type'] == 'tool_execution_update']
        calls = updates[-1]['partialResult']['details']['calls']
        journey.check(start['toolName'] == 'codemode' and updates[-1]['toolCallId'] == start['toolCallId']
                      and [call['name'] for call in calls] == names and all(
                          call['id'] == start['toolCallId'] + '/?' and call['status'] == 'running'
                          and json.loads(call['args']) == {'path': f'p{i}'} for i, call in enumerate(calls)
                      ), f'{label} shows all running placeholders before any child starts')
        return before

    late = 'PENDING-LATE'
    before = pending_turn(late, 'text(await tools.Late.Search({path:"p0"}));', ['late__Search'])
    (workspace / 'release-late').touch()
    wait_frame(lambda: 'late__search p0' in section(late) and len(starts_since(before)) == 2,
               'canonical child running after late registration', seconds=10)
    [start, child] = starts_since(before)
    running = section(late)
    journey.check(child['parentToolCallId'] == start['toolCallId'] and child['toolName'] == 'late__search'
                  and '1 call · 1 running' in running and running.lower().count('late__search') == 1,
                  'The canonical running child replaces the mixed-case placeholder exactly once')
    (workspace / 'release-child').touch()
    results = end_turn(late, before)
    [parent] = [item for item in results if item['toolName'] == 'codemode']
    [call] = parent['result']['details']['calls']
    completed = section(late)
    success_summary = '1 call · 1 ok' if is_antigravity else '1 call · 1 completed'
    journey.check(not parent['isError'] and call['id'] == child['toolCallId'] and call['status'] == 'ok'
                  and call['name'] == 'late__search' and success_summary in completed
                  and completed.lower().count('late__search') == 1 and 'LATE-TOOL-OK' in completed,
                  'One real child completes and the script receives its output')

    label = 'PENDING-CAUGHT'
    errors = {'lost__read': 'refused', 'docs__missing': 'no such tool'}
    if pending_timeout:
        errors['slow__wait'] = 'still connecting after a minute'
    names = list(errors) if pending_timeout else [*errors, 'idle__wait']
    calls = [f'tools.{name}({{path:"p{i}"}})' for i, name in enumerate(names)]
    if not pending_timeout:
        # The missing tool rejects first. Pi cancels the unfinished sibling on script exit.
        calls = [calls[0], f'Promise.race([{calls[1]}, {calls[2]}])']
    code = 'await Promise.allSettled([' + ', '.join(calls) + ']); text("CAUGHT-OK");'
    before = pending_turn(label, code, names)
    (workspace / 'release-lost').touch()
    (workspace / 'release-docs').touch()
    [parent] = end_turn(label, before, seconds=80 if pending_timeout else 30)
    details = parent['result']['details']['calls']
    secret = 'FIXTURE-CONNECTION-VALUE'
    journey.check(not parent['isError'] and len(starts_since(before)) == 1
                  and [item['name'] for item in details] == names
                  and all(item['id'] == parent['toolCallId'] + '/?' for item in details)
                  and secret in details[0]['error'], 'Caught calls share the placeholder ID without nested executions')
    summary = f'3 calls · {len(errors)} failed' + ('' if pending_timeout else ' · 1 cancelled')

    def verify_caught(stage):
        frame = section(label)
        journey.check(summary in frame and skin['script'] in frame and 'CAUGHT-OK' in frame
                      and all(f'{name} p{i}' in frame for i, name in enumerate(names)) and '0 calls' not in frame
                      and secret not in frame and '[redacted]' in frame,
                      f'{stage} card preserves every pending failure under a successful script')
        inspect(f'{stage} caught calls')
        for i, item in enumerate(details):
            name = item['name']
            status = 'error' if name in errors else 'cancelled'
            if i:
                journey.keys(b'\x1b[B', f'Select {name}')
            wait_frame(lambda: f"{skin['selector']} {name}" in journey.view(), f'{stage} selected {name}')
            # Only the right pane proves which error belongs to the selection.
            panel = ' '.join(row.rsplit('│', 2)[1].strip() for row in journey.screen.display if row.count('│') >= 3)
            journey.check(item['status'] == status and f'{name} p{i}' in panel and f'Status: {status}' in panel
                          and 'No calls' not in journey.view() and 'Raw result unavailable' in panel and secret not in journey.view()
                          and (name not in errors or ('Error:' in panel and errors[name] in panel))
                          and (i != 0 or '[redacted]' in panel), f'{stage} inspector retains sanitized details for {name}')
        journey.keys(b'\x1b', 'Close pending inspector')
        wait_frame(lambda: skin['inspector'] not in journey.view(), f'{stage} closed pending inspector')

    verify_caught('live')
    journey.stop()
    messages = (json.loads(line).get('message', {}) for session in (journey.root / 'sessions').rglob('*.jsonl')
                for line in session.read_text().splitlines())
    [saved] = [msg for msg in messages if msg.get('role') == 'toolResult' and msg['toolCallId'] == parent['toolCallId']]
    journey.check(not saved.get('nestedCalls') and saved['details']['calls'] == details,
                  'Pi persists the caught attempts as parent metadata alone')
    journey.start(['--continue'])
    verify_caught('restored')
    journey.stop()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('profile', choices=PROFILES)
    parser.add_argument('mode', choices=('regular', 'fullscreen'))
    parser.add_argument('--no-color', action='store_true')
    parser.add_argument('--pending-timeout', action='store_true', help='Wait for the real one-minute namespace deadline')
    args = parser.parse_args()
    package = REPO / 'extensions' / args.profile
    variant = ('-no-color' if args.no_color else '') + ('-timeout' if args.pending_timeout else '')
    journey = PtyJourney(REPO, args.mode, f'{args.profile}-remote{variant}',
                         lambda evidence, label: doctor(REPO, package, evidence, label))
    passed = False
    try:
        verify(journey, args.profile, args.no_color, args.pending_timeout)
        passed = True
    except BaseException:
        failure = traceback.format_exc()
        (journey.evidence / 'failure.txt').write_text(failure)
        print(failure)
    return 0 if journey.finish(passed) else 1


if __name__ == '__main__':
    sys.exit(main())
