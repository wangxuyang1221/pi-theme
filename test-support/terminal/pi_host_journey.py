"""Pi host behavior at the installed UI boundary."""
import base64
from contextlib import contextmanager
import hashlib
import json
import os
from pathlib import Path
import re


def resume_reports(raw, token):
    reports = []
    for packet in re.findall(rb'\x1b\]7577;([^\x1b\x07]+)(?:\x1b\\|\x07)', raw):
        body, signature = packet.rsplit(b':mac=', 1)
        assert signature.decode() == hashlib.sha256(body + b':' + token.encode()).hexdigest()
        fields = dict(field.split('=', 1) for field in body.decode().split(':'))
        if 'argv' in fields:
            fields['argv'] = [base64.b64decode(arg, validate=True).decode() for arg in fields['argv'].split(',')]
        reports.append(fields)
    return reports


@contextmanager
def preserve_file(path):
    original = path.read_bytes() if path.exists() else None
    try:
        yield
    finally:
        if original is None:
            path.unlink(missing_ok=True)
        else:
            path.write_bytes(original)


def draft_visible(journey, text, prompt):
    return any(row.strip() == (prompt + ' ' + text).strip() for row in journey.screen.display)


def empty_composer_visible(journey, prompt):
    for row in journey.screen.display:
        glyph, _, content = row.strip().partition(' ')
        if glyph == prompt and (not content or content.lstrip().startswith(('Ask ', 'Try "'))):
            return True
    return False


def verify_editor_inputs(journey, prompt):
    backward, forward = b'\x1b[127;2u', b'\x1b[3;2~'
    bindings = journey.root / 'agent/keybindings.json'

    def edit(keys, expected, label):
        journey.keys(keys, label)
        journey.wait(lambda: draft_visible(journey, expected, prompt), label + ': ' + expected)

    edit(b'abcd\x1b[D\x1b[D', 'abcd', 'Place cursor between b and c')
    edit(backward, 'acd', 'Default Shift+Backspace deletes b')
    edit(forward, 'ad', 'Default Shift+Delete deletes c')
    journey.keys(b'\x05\x15', 'Clear default-key draft')
    with preserve_file(bindings):
        previous = json.loads(bindings.read_text()) if bindings.exists() else {}
        journey.save_keybindings({**previous, 'tui.editor.deleteCharBackward': ['f9'],
                                  'tui.editor.deleteCharForward': ['f10']})
        journey.reload()
        edit(b'abcd\x1b[D\x1b[D', 'abcd', 'Place remapped cursor between b and c')
        # Insert a marker after both old keys so the observed frame must postdate their delivery.
        edit(backward + forward + b'X', 'abXcd', 'Unbound Shift keys leave both neighbors intact')
        edit(b'\x1b[20~', 'abcd', 'F9 deletes backward')
        edit(b'\x1b[21~', 'abd', 'F10 deletes forward')
        journey.keys(b'\x05\x15', 'Clear remapped draft')
    journey.reload()

    filename = '-dash-180.txt'
    path = journey.root / 'workspace' / filename
    with preserve_file(path):
        path.touch()
        before = len(journey.records())
        journey.keys(b'@-', 'Open native file completion with a leading dash')
        journey.wait(lambda: filename in journey.view(), 'Dash-prefixed file offered')
        edit(b'\t', '@' + filename, 'Tab inserts the exact attachment path')
        journey.check(not any(e['type'] == 'request' for e in journey.records()[before:]),
                      'Accepting the dash-prefixed attachment sends no model request')
        journey.keys(b'\x05\x15', 'Clear attachment draft')


def context_observation(journey):
    before = len(journey.records())
    journey.command('/audit-context')

    def observations():
        return [e['data'] for e in journey.records()[before:] if e['type'] == 'audit_context']

    journey.wait(observations, 'host context observation')
    return observations()[-1]


def verify_tree_leaf(journey, text, prompt, skill_body=None):
    # Use a stopped session's real records through its user message; leave the source intact.
    journey.request(text, {'reply': 'TREE-SEED-DONE'})
    source = Path(context_observation(journey)['sessionFile'])
    journey.stop()
    records = [json.loads(line) for line in source.read_text().splitlines()]
    def user_text(message):
        content = message['content']
        return content if isinstance(content, str) else ''.join(part['text'] for part in content if part['type'] == 'text')

    leaf_index = next(i for i, e in enumerate(records) if e.get('message', {}).get('role') == 'user'
                      and user_text(e['message']) == text)
    leaf = records[leaf_index]
    journey.check(bool(leaf['parentId']), 'The selected user leaf has a parent')
    copy = journey.root / 'sessions/tree-copy.jsonl'
    copy.write_text(''.join(json.dumps(e) + '\n' for e in records[:leaf_index + 1]))
    journey.start(['--session', str(copy)])
    if skill_body:
        journey.wait(lambda: '[skill] log-analyzer' in journey.view(), 'Activation card visible before tree navigation')
    before = len(journey.records())
    journey.command('/tree')
    journey.wait(lambda: 'Session Tree' in journey.view() and text in journey.view(), 'Current user leaf in native tree')
    journey.keys(b'\r', 'Select the current leaf')
    journey.wait(lambda: 'Summarize branch?' in journey.view(), 'Branch summary choices')
    journey.keys(b'\r', 'Choose No summary')
    journey.wait(lambda: 'Navigated to selected point' in journey.view() and draft_visible(journey, text, prompt),
                 'Native tree restores the original user text to the editor')
    events = journey.records()[before:]
    target, parent = leaf['id'], leaf['parentId']
    journey.check([e['data'] for e in events if e['type'] == 'session_before_tree'] == [
        {'targetId': target, 'oldLeafId': target, 'commonAncestorId': parent, 'entriesToSummarize': [target]}
    ], 'The before-tree event identifies the user leaf, its parent, and the abandoned entry')
    journey.check([e['data'] for e in events if e['type'] == 'session_tree'] == [
        {'oldLeafId': target, 'newLeafId': parent}], 'Tree navigation moves the leaf to the parent')
    if skill_body:
        journey.check('[skill] log-analyzer' not in journey.view(), 'The abandoned activation card disappears')
    (journey.root / 'plan.json').write_text(json.dumps({'reply': 'TREE-RESUBMITTED'}))
    journey.keys(b' edited\r', 'Edit and submit the restored draft')
    journey.wait(lambda: 'TREE-RESUBMITTED' in journey.view() and any(
        e['type'] == 'agent_settled' for e in journey.records()[before:]), 'Edited tree turn settles')
    requests = [e['data'] for e in journey.records()[before:] if e['type'] == 'request']
    journey.check(len(requests) == 1, 'Exactly one model request follows tree navigation and resubmission')
    users = [user_text(m) for m in requests[0] if m['role'] == 'user']
    journey.check(sum(text in message for message in users) == 1 and users[-1].endswith(text + ' edited'),
                  'Only the edited user turn reaches model context')
    if skill_body:
        journey.check(users[-1].count(skill_body) == 1 and journey.view().count('[skill] log-analyzer') == 1,
                      'Resubmission shows one activation card and injects one skill body')


def themed_footer_visible(journey, context_marker):
    model = journey.cli[journey.cli.index('--model') + 1]
    rows = journey.screen.display
    if context_marker == 'Context':
        return any(model in line and context_marker in line for line in rows)
    return any(model in line for line in rows) and any(
        line.startswith('─') and context_marker in line for line in rows)


def verify_quote_and_usage(journey, prompt, context_marker, interrupt_hint):
    journey.request('Quote style probe', {'reply': '> - quoted item'})
    theme_file, = (journey.root / 'installed/package/themes').glob('*.json')
    theme = json.loads(theme_file.read_text())

    def expected(token):
        color = theme['colors'][token]
        return theme['vars'].get(color, color).lstrip('#').lower()

    row = next(y for y, line in enumerate(journey.screen.display) if '│ - quoted item' in line)
    start = journey.screen.display[row].index('│ - quoted item')
    cells = journey.screen.buffer[row]
    journey.check(cells[start].fg == expected('mdQuoteBorder') and cells[start + 2].fg == expected('mdListBullet')
                  and cells[start + 2].italics and all(cells[x].fg == expected('mdQuote') and cells[x].italics
                  for x in range(start + 4, start + 15)), 'Quote border, list marker and italic quote text retain theme styles')

    before = len(journey.records())
    journey.command('/audit-append-usage')
    journey.wait(lambda: 'Cache warmed (audit redraw): $0.125' in journey.view(), 'Synthetic usage redraws the cost notice')
    entries = [e['data'] for e in journey.records()[before:] if e['type'] == 'audit_usage']
    journey.check(len(entries) == 1 and entries[0]['type'] == 'usage' and entries[0]['usage']['totalTokens'] == 10
                  and entries[0]['usage']['cost']['total'] == 0.125, 'The session leaf contains the exact synthetic usage')
    session = Path(context_observation(journey)['sessionFile'])
    journey.check(entries[0] in [json.loads(line) for line in session.read_text().splitlines()],
                  'The synthetic usage entry is persisted in the session')
    journey.check(themed_footer_visible(journey, context_marker),
                  'The themed model and context labels survive the usage redraw')
    journey.check(interrupt_hint.lower() not in journey.view().lower(),
                  'Appending usage leaves Working idle')
    (journey.root / 'plan.json').write_text(json.dumps({'reply': 'Redraw proof. ' * 400}))
    journey.keys(b'redraw-proof', 'Type after usage redraw')
    journey.wait(lambda: draft_visible(journey, 'redraw-proof', prompt), 'The themed editor accepts input after usage redraw')
    journey.keys(b'\r', 'Submit after usage redraw')
    journey.wait(lambda: interrupt_hint in journey.view() and 'Redraw proof.' in journey.view(),
                 'Themed Working is visible during the next stream')
    journey.wait(lambda: interrupt_hint not in journey.view() and any(
        e['type'] == 'agent_settled' for e in journey.records()[before:]), 'Working clears after the stream')


def verify_invalid_keybindings_warning(journey, prompt, context_marker):
    bindings = journey.root / 'agent/keybindings.json'
    warning = 'Invalid keybindings file'

    def probe_composer(draft, label):
        journey.keys(draft.encode(), f'Type {label}')
        journey.wait(lambda: draft_visible(journey, draft, prompt), f'The themed editor accepts input {label}')
        journey.check(themed_footer_visible(journey, context_marker), f'The themed footer remains visible {label}')
        journey.keys(b'\x15', f'Clear draft {label}')
        journey.wait(lambda: empty_composer_visible(journey, prompt), f'The themed editor clears the draft {label}')

    with preserve_file(bindings):
        bindings.write_text('{broken')
        journey.reload()
        journey.wait(lambda: warning in journey.view(), 'Invalid keybindings warning after reload')
        probe_composer('invalid-keys', 'with invalid keybindings')

    journey.reload()
    probe_composer('restored-keys', 'after restoring keybindings')
    journey.check('Reloaded keybindings' in journey.view() and warning not in journey.view(),
                  'Reload after restoring keybindings succeeds without the warning')
    journey.snap('keybindings warning cleared')


def verify_first_run_intro(journey, header, prompt):
    agent = journey.root / 'agent'
    settings_file = agent / 'settings.json'
    caption, dismiss_hint = 'Radius extends your Pi', ' to return'
    fullscreen = journey.mode == 'fullscreen'
    with preserve_file(settings_file), preserve_file(agent / 'keybindings.json'):
        settings = json.loads(settings_file.read_text())
        settings['radiusIntroShown'] = False
        if fullscreen:
            journey.save_keybindings({})
            settings['showHardwareCursor'] = True
        journey.save_settings(settings)
        journey.start()
        if fullscreen:
            journey.wait(lambda: dismiss_hint in journey.view(),
                         'First-run Radius intro offers its dismiss key', seconds=30)
            before_dismissal = len(journey.raw)
            journey.keys(b'\x1b', 'Dismiss the first-run Radius intro with Esc')
            # The 2.4-second rewind redraws the composer before returning focus and showing its cursor.
            journey.wait(lambda: journey.raw.find(b'\x1b[?25h', before_dismissal) != -1
                         and dismiss_hint not in journey.view() and header in journey.view()
                         and empty_composer_visible(journey, prompt),
                         'The themed header, prompt and cursor return after the Radius rewind', seconds=10)
            journey.keys(b'x', 'Type after the first-run Radius intro')
            journey.wait(lambda: draft_visible(journey, 'x', prompt), 'The themed composer accepts input after the intro')
            journey.keys(b'\x15', 'Clear the first-run composer draft')
            journey.wait(lambda: empty_composer_visible(journey, prompt), 'The themed composer clears the first-run draft')
            journey.stop()
            journey.check(json.loads(settings_file.read_text()).get('radiusIntroShown') is True,
                          'Fullscreen Pi persists Radius intro completion')
            journey.start()

        journey.settle(3)
        journey.check(caption not in journey.view() and dismiss_hint not in journey.view()
                      and header in journey.view() and empty_composer_visible(journey, prompt),
                      'Startup shows the themed UI without the Radius intro')
        journey.snap('startup without Radius intro')
        journey.stop()
        if not fullscreen:
            journey.check(json.loads(settings_file.read_text()).get('radiusIntroShown') is False,
                          'Regular Pi leaves the Radius intro unshown')


def verify_pi_host(journey, header, *, prompt=None, context_marker='Context', interrupt_hint='to interrupt'):
    prompt = prompt or ('❯' if header.startswith('Claude') else '›')
    agent = journey.root / 'agent'
    original_env = journey.env.copy()
    try:
        with preserve_file(agent / 'models.json'):
            verify_profile_and_resume(journey, header, prompt)
    finally:
        journey.env.clear()
        journey.env.update(original_env)
    settings_file = agent / 'settings.json'
    with preserve_file(settings_file):
        settings = json.loads(settings_file.read_text())
        settings['notices'] = {**settings.get('notices', {}), 'cacheWarming': True}
        journey.save_settings(settings)
        journey.start()
        verify_editor_inputs(journey, prompt)
        verify_quote_and_usage(journey, prompt, context_marker, interrupt_hint)
        verify_tree_leaf(journey, 'Tree leaf 180', prompt)
        verify_invalid_keybindings_warning(journey, prompt, context_marker)
        journey.stop()
    verify_first_run_intro(journey, header, prompt)


def verify_profile_and_resume(journey, header, prompt):
    check, wait = journey.check, journey.wait
    root = journey.root
    agent = root / 'agent'
    decoy = root / 'unused-agent'
    check(b'\x1b]7577;' not in journey.raw, 'Previous tokenless session emitted no resume packet through quit')
    decoy.mkdir()
    sentinel = decoy / 'settings.json'
    contents = '{"defaultProjectTrust":"never","theme":"unused-profile","shellCommandPrefix":"export UNUSED_PROFILE=wrong-directory"}'
    sentinel.write_text(contents)
    # An atime older than mtime makes a real read observable on relatime mounts, too.
    control = root / 'atime-control'
    control.write_text(contents)
    old_atime = 946684800_000_000_000
    for path in (sentinel, decoy, control):
        os.utime(path, ns=(old_atime, path.stat().st_mtime_ns))
    control.read_bytes()
    tracks_reads = control.stat().st_atime_ns != old_atime
    original_stat = sentinel.stat()
    journey.env['PI_CODING_AGENT_DIR'] = str(decoy)
    token = 'offline-pty-program-resume'
    journey.env['OSC7577_TOKEN'] = token
    (agent / 'models.json').write_text('{invalid')
    journey.start(['--agent-dir', str(agent)])
    wait(lambda: re.search(r'Warning:.*Failed to parse models.json', journey.view()), 'invalid model configuration warning')
    check(header in journey.view(), 'Explicit profile loads its installed UI')

    def requests():
        return [event['data'] for event in journey.records() if event['type'] == 'request']

    # Empty history lets the real copy handler run without changing the system clipboard.
    baseline = len(requests())
    journey.keys(b'/cop', 'type a partial copy command')
    wait(lambda: re.search(r'^\s*→\s+/?copy\b', journey.view(), re.M), 'copy suggestion selected')
    alt_enter = b'\x1b[13;3u'
    journey.keys(alt_enter, 'Alt+Enter completes the idle copy command')
    wait(lambda: 'No agent messages to copy yet.' in journey.view(), 'idle copy handler responded')
    (root / 'workspace/unique-path-170.txt').touch()
    journey.keys(b'@unique-path-', 'start a file completion')
    wait(lambda: 'unique-path-170.txt' in journey.view(), 'file autocomplete visible')
    journey.keys(alt_enter, 'Alt+Enter applies the path')
    journey.settle()
    check(any(re.match(rf'^\s*{re.escape(prompt)}\s*@?unique-path-170\.txt\s*$', row) for row in journey.screen.display)
          and len(requests()) == baseline, 'Path remains in the editor without a model request')
    journey.snap('completed path draft')
    journey.keys(b'\x05\x15', 'clear completed draft')

    base = context_observation(journey)
    payload = 'usage-' * 2200
    (root / 'workspace/context-sample.txt').write_text(payload + '\nCONTEXT-END\n')
    for prefix, excluded in [('!!', True), ('!', False)]:
        before = len(journey.raw)
        journey.command(prefix + 'cat context-sample.txt')
        wait(lambda: b'CONTEXT-END' in journey.raw[before:], 'real user Bash output ' + prefix)
        journey.settle()
        observed = context_observation(journey)
        last = observed['bash'][-1]
        check(last['length'] >= len(payload) and last['excluded'] == excluded and last['command'] == 'cat context-sample.txt',
              'Session records the expected Bash output and exclusion flag for ' + prefix)
        tokens = observed['usage']['tokens']
        check(tokens == base['usage']['tokens'] if excluded else tokens > base['usage']['tokens'],
              'Host token estimate stays fixed for !! and increases for ! (' + prefix + ')')

    proof = root / 'workspace/child-environment'
    result = journey.request('Execute child environment probe', {
        'calls': [{'name': 'bash', 'arguments': {'command': 'printf "%s/%s" "${OSC7577_TOKEN-unset}" "${UNUSED_PROFILE-unset}" > child-environment'}}],
        'reply': 'MODEL-WITH-INVALID-CONFIG-OK',
    })[-1]
    check(not result['isError'] and proof.read_text() == 'unset/unset' and 'MODEL-WITH-INVALID-CONFIG-OK' in journey.view(),
          'Fixture model completes with malformed models.json and child Bash sees neither the token nor decoy shell settings')

    # Queue only once there is a live model request and a visible streamed response.
    before = len(requests())
    (root / 'plan.json').write_text(json.dumps({'reply': 'STREAM-170 ' + 'Follow-up acceptance. ' * 160}))
    journey.command('Stream before queue')
    wait(lambda: len(requests()) == before + 1 and 'STREAM-170' in journey.view(), 'live stream before follow-up')
    journey.keys(b'QUEUED-170' + alt_enter, 'queue a follow-up while streaming')
    wait(lambda: re.search(r'Follow.up:\s*QUEUED-170', journey.view(), re.I), 'visible pending follow-up')
    check(len(requests()) == before + 1, 'Pending follow-up waits for the active response')
    (root / 'plan.json').write_text(json.dumps({'reply': 'FOLLOW-UP-DELIVERED'}))
    wait(lambda: len(requests()) == before + 2 and 'FOLLOW-UP-DELIVERED' in journey.view(), 'queued turn received')
    last = requests()[-1][-1]
    check(last['role'] == 'user' and 'QUEUED-170' in json.dumps(last['content']), 'Provider receives the complete queued user turn')

    reports = resume_reports(journey.raw, token)
    expected = ['pi', '--agent-dir', str(agent), '--session-dir', str(root / 'sessions'), '--session', base['sessionId']]
    for i, arg in enumerate(journey.cli):
        if arg in ('--no-skills', '--no-context-files', '--no-prompt-templates'):
            expected.append(arg)
        elif arg in ('--tools', '-e'):
            expected.extend(journey.cli[i:i + 2])
    check(any(report.get('argv') == expected for report in reports), 'Authenticated resume argv reproduces session, profile, restrictions and extension')
    offset = len(journey.raw)
    journey.stop()
    ending = resume_reports(journey.raw[offset:], token)
    check(bool(ending) and ending[-1].get('clear') == '1', 'Native quit clears the registered session')
    final_stat = sentinel.stat()
    journey.actions.append({'decoyReadTimestampsAvailable': tracks_reads})
    if tracks_reads:
        check(final_stat.st_atime_ns == original_stat.st_atime_ns and decoy.stat().st_atime_ns == old_atime,
              'Host neither reads decoy settings nor enumerates the decoy directory')
    check((final_stat.st_ino, final_stat.st_mtime_ns) == (original_stat.st_ino, original_stat.st_mtime_ns),
          'Host leaves decoy settings in place without rewriting them')
    check(list(decoy.iterdir()) == [sentinel] and sentinel.read_text() == contents, 'Environment profile retains only its original sentinel')
