"""Drive Antigravity's skill menu, active skills bar and activation card in an installed Pi terminal."""

from inline_journey import CTRL_O, ENTER, ESC, SKILLS, TAB

COOL = ('78c4fa', '4285f4', '7c74e4', 'b28ee8')
WARM = ('eac658', 'f2922e', 'ec6854')
COOL_METER = ['5f98c2', '477cbf', '3f67bc', '595fb4', '7264b3', '8a70b5']
WARM_METER = ['b49a49', 'b68a3c', 'b97a2f', 'b96d2f', 'b7603b', 'b65346']
MENU = [('temp-guide', 'project'), ('release-check', 'manual'), ('report-gen', 'user'), ('log-analyzer', 'in use')]
BAR = '   ·  will load   '


def cells(j, y, start, length):
    return [j.screen.buffer[y][x] for x in range(start, start + length)]


def plain_row(j, y):
    # Pi may add its own reset after each line. The entire visible row must be contiguous in the PTY.
    row, cols = j.line_text_cols(y)
    text = row.rstrip()
    return text.encode() in j.raw and all(
        c.fg == c.bg == 'default' and not (c.underscore or c.italics or c.bold or c.reverse)
        for c in cells(j, y, 0, cols[len(text) - 1] + 1))


def gradient(stops, length):
    """Sample the design stops at each glyph, including punctuation and the ellipsis."""
    if length == 1:
        return [stops[0]]
    n = length - 1
    colors = [bytes.fromhex(color) for color in stops]
    result = []
    for i in range(n):
        segment, rem = divmod(i * (len(colors) - 1), n)
        a, b = colors[segment:segment + 2]
        result.append(bytes((x * (n - rem) + y * rem + n // 2) // n for x, y in zip(a, b)).hex())
    return result + [stops[-1]]


def styled_name(j, token, surface, manual=False):
    text, separator, underline = {
        'composer': ('c8dcf8', '606c7c', ('5e6a7a',)),
        'sent': ('d0e2fb', '6e7c90', ('768498',)),
        'menu': ('f5f7fa', '66738a', WARM if manual else COOL),
        'card': ('dbe6f8', '66738a', WARM if manual else COOL),
    }[surface]
    if not token or not all(c.underscore and c.italics == (surface in ('composer', 'sent') and c.data not in '-._')
                            for c in token):
        return False
    if 'COLORTERM' not in j.env:
        return all(c.underline_color is None and c.fg != 'default' for c in token)
    expected = list(underline) * len(token) if len(underline) == 1 else gradient(underline, len(token))
    return ([c.underline_color for c in token] == expected
            and all(c.fg == (separator if c.data in '-._' else text) for c in token))


def menu_frame(j, items, selected, label):
    width = j.screen.columns
    hints = '↑↓ move   tab insert   esc close' if width >= 60 else 'tab insert   esc close' if width >= 40 else ''
    footer = f'   {selected + 1} / {len(items)}' + ('     ' + hints if hints else '')
    j.snap(label)
    rows = j.rows()
    if not j.observe('inline-autocomplete', rows.count(footer) == 1, f'{label}: exact footer {footer!r}'):
        return
    end = rows.index(footer)
    start = end - len(items)
    plain = 'NO_COLOR' in j.env
    j.observe('inline-theme-bridge', start >= 2 and rows[start - 2].startswith(' > ')
              and (not plain or plain_row(j, end)), f'{label}: menu follows the editor bottom divider')
    # The four ASCII fixture names require at most 13 columns, 12 in the narrowest view.
    name_width = 13 if len(items) == 4 and width >= 44 else 12
    desc_col = 3 + name_width + 2
    desc_room = width - desc_col - (12 if width >= 54 else 2)
    for i, (name, scope) in enumerate(items):
        y = start + i
        active = i == selected
        visible = name if len(name) <= name_width else name[:name_width - 1] + '…'
        desc = SKILLS[name][0]
        if len(desc) > desc_room:
            desc = desc[:desc_room - 1] + '…'
        expected = (' ▎ ' if active else '   ') + visible.ljust(name_width) + '  ' + desc
        if width >= 54:
            expected = expected.ljust(width - 2 - len(scope)) + scope
        token = cells(j, y, 3, len(visible))
        if plain:
            style = plain_row(j, y)
        elif active:
            style = styled_name(j, token, 'menu', SKILLS[name][2])
            if 'COLORTERM' in j.env:
                style = style and j.screen.buffer[y][1].fg == '4285f4'
        else:
            style = all(c.fg == '8a95a5' and not c.underscore and not c.italics for c in token)
            if width >= 54:
                style = style and all(c.fg == '4f5a6b' for c in cells(j, y, width - 2 - len(scope), len(scope)))
        if not plain and 'COLORTERM' in j.env:
            style = style and all(c.fg == ('cad3de' if active else '6e7a8a') and not c.underscore
                                  for c in cells(j, y, desc_col, len(desc)))
        j.observe('inline-autocomplete', rows[y] == expected and style,
                  f'{label}: {name} has the expected rail, name, description and scope at {width} columns')


def query(j, prefix, key, label):
    before = len(j.requests())
    j.type_text(prefix + 'lo', per_char=True)
    j.wait(j.has_pending_menu, label + ' ready')
    menu_frame(j, [('log-analyzer', 'user')], 0, label)
    sigil = j.cells_of(prefix[-1], r'^ > ')
    query_cells = j.cells_of('lo', r'^ > ')
    active = ' > ' + prefix + 'lo' in j.rows() and sigil and query_cells
    if 'NO_COLOR' in j.env:
        active = active and all(c.fg == 'default' and not (c.italics or c.underscore) for c in sigil + query_cells)
    else:
        color = '5e6a7a' if 'COLORTERM' in j.env else None
        active = active and all(c.italics and c.underscore and c.underline_color == color for c in query_cells)
    if 'NO_COLOR' not in j.env and 'COLORTERM' in j.env:
        active = (active and sigil[0].fg == '6e7a8a' and not sigil[0].underscore
                  and all(c.fg == '9aa4b2' for c in query_cells))
    j.observe('inline-cjk' if prefix.startswith('先用') else 'inline-composer', active,
              f'{label}: literal sigil and query have the active trigger treatment')
    j.keys(key, 'Accept the completion' if key != ESC else 'Dismiss the completion')
    j.settle()
    j.snap(label + ' result')
    if key == ESC:
        draft = prefix + 'lo'
    else:
        draft = ('$' if 'NO_COLOR' in j.env else ' ') + 'log-analyzer'
    j.observe('inline-theme-bridge', ' > ' + draft in j.rows() and not j.has_pending_menu()
              and len(j.requests()) == before, f'{label}: key leaves the expected draft without submitting')


def check_menu(j):
    query(j, '$', ENTER, 'Enter on $lo')
    for sigil in ['$', '＄', '￥']:
        if sigil != '$':
            j.clear_editor()
            query(j, sigil, TAB, f'Tab on {sigil}lo')
        hidden = j.cell_before('log-analyzer', '^ > ')
        j.observe('inline-composer', styled_name(j, j.cells_of('log-analyzer', '^ > '), 'composer')
                  and hidden and hidden.data == ' ' and hidden.bg == 'default' and not hidden.underscore,
                  f'{sigil} completion hides one cell and preserves the italic composer palette')
        j.keys(b'\x01', 'Ctrl+A reveals the accepted ASCII sigil')
        j.settle()
        j.snap(f'cursor after {sigil} completion')
        j.observe('inline-composer', ' > $log-analyzer' in j.rows() and j.cells_of('$', '^ > ')[0].reverse,
                  f'{sigil} completion reveals $ at the original cursor column')
    j.keys(b'\x05', 'Ctrl+E moves to the end')
    j.type_text('$')
    j.wait(j.has_pending_menu, 'all four skills')
    menu_frame(j, MENU, 0, 'project selected')
    j.keys(b'\x1b[B', 'Down selects the manual skill')
    j.settle()
    menu_frame(j, MENU, 1, 'manual selected')
    for width in (60, 59, 58, 54, 53, 40, 39):
        j.resize(width)
        menu_frame(j, MENU, 1, f'menu at {width}')
    j.resize(140)
    if j.mode == 'fullscreen':
        j.check(b'\x1b[?1006h' in j.raw, 'Pi enables mouse reporting')
        j.wait(lambda: j.find_rows(r'^   2 / 4\b'), 'mouse target after resize')
        footer = j.find_rows(r'^   2 / 4\b')[0] + 1
        before = len(j.requests())
        j.keys(f'\x1b[<0;6;{footer}M\x1b[<0;6;{footer}m'.encode(), 'Click the footer')
        j.settle()
        menu_frame(j, MENU, 1, 'footer click preserves selection')
        j.keys(f'\x1b[<65;6;{footer}M'.encode(), 'Wheel down over the footer')
        j.settle()
        menu_frame(j, MENU, 2, 'wheel moves selection')
        y = footer - 3
        j.keys(f'\x1b[<0;6;{y}M\x1b[<0;6;{y}m'.encode(), 'Click the unselected second row')
        j.settle()
        j.snap('clicked manual skill')
        j.observe('inline-autocomplete', ' >  log-analyzer  release-check' in j.rows() and not j.has_pending_menu()
                  and len(j.requests()) == before, 'Click inserts the pointed skill without submitting')
    j.clear_editor()
    j.type_text('＄log-analyzer 尾')
    j.snap('literal wide sigil')
    hidden = j.cells_of('  log-analyzer', r'^ > ')
    j.observe('inline-composer', ' >   log-analyzer 尾' in j.rows() and styled_name(j, hidden[2:], 'composer')
              and all(c.bg == 'default' and not c.underscore for c in hidden[:2]),
              'A typed full-width dollar occupies two transparent cells')
    j.keys(b'\x01', 'Reveal the full-width sigil')
    j.settle()
    j.snap('wide sigil under cursor')
    j.observe('inline-composer', ' > ＄log-analyzer 尾' in j.rows() and j.cells_of('＄', '^ > ')[0].reverse,
              'The wide cursor reveals the original full-width dollar')
    j.clear_editor()
    (j.root / 'workspace/pick-proof.txt').touch()
    for trigger, item in [('/cop', '/?copy'), ('@pick-p', r'@?pick-proof\.txt')]:
        j.type_text(trigger)
        j.observe('inline-autocomplete', j.wait_quiet(lambda: j.find_rows(r'^\s*→\s+' + item + r'\b'),
                  f'host menu for {trigger}') and not j.has_pending_menu(), f'{trigger} keeps the host menu')
        j.keys(ESC, 'Dismiss the host menu')
        j.settle(.2)
        j.clear_editor()


def check_bar(j, suffix, label):
    j.snap(label)
    rows = j.rows()
    hits = j.find_rows('will load')
    ok = len(hits) == 1 and rows[hits[0]] == BAR + suffix and any(r.startswith(' > ') for r in rows[:hits[0]])
    if ok:
        y = hits[0]
        if 'NO_COLOR' in j.env:
            ok = plain_row(j, y)
        else:
            ok = (not any(c.underscore for c in cells(j, y, 0, len(rows[y])))
                  and j.screen.buffer[y][3].fg == '424c60' and j.fg_of('will load') == {'465061'})
            for part in suffix.split('  ·  '):
                ink = '7a6a4e' if '(manual)' in part else '5c6779'
                ok = ok and j.fg_of(part.removesuffix('…'), 'will load') == {ink}
            if '  ·  ' in suffix:
                ok = ok and j.fg_of('·', 'will load') == {'2e3542'}
    j.observe('inline-composer', ok, f'{label}: one quiet bar below the draft with {suffix!r}')


def check_active_bar(j):
    j.type_text('$log-analyzer 和 $report-gen 尾')
    j.observe('inline-composer', ' >  log-analyzer 和  report-gen 尾' in j.rows(),
              'Both committed mentions keep their position in the Chinese draft')
    check_bar(j, 'log-analyzer  ·  report-gen', 'two-skill draft')
    for width, text in [(48, 'log-analyzer  ·  report-gen'), (47, '2 skills'), (24, '2 ski…')]:
        j.resize(width)
        check_bar(j, text, f'bar at {width}')
    j.resize(23)
    j.snap('bar at 23')
    j.observe('inline-composer', 'will load' not in j.view() and 'log-analyzer' in j.view(),
              'At 23 columns the bar disappears and the draft remains')
    j.resize(140)
    j.clear_editor()
    j.type_text('$release-check')
    check_bar(j, 'release-check (manual)', 'manual skill bar')
    j.resize(47)
    check_bar(j, '1 skill', 'single compact skill')
    j.resize(140)
    j.clear_editor()


def check_card(j, label, bubble, details):
    """Each fixture specifies the displayed size/status and expected filled cells, independently of the session."""
    plain = 'NO_COLOR' in j.env
    names = list(details)
    title = f' • Loaded {len(names)} skill' + ('s' if len(names) != 1 else '')
    summary = title + '  ' + ' · '.join(names) + '  (ctrl+o to expand)'
    rows = j.rows()
    j.snap(label + ' collapsed')
    found = rows.count(summary) == 1 and bubble in rows
    if found:
        top = rows.index(summary)
        user = rows.index(bubble)
        found = 0 < user - top <= 6 and not any(rows[top + 1:user])
        if plain:
            found = found and plain_row(j, top)
        else:
            found = found and all(styled_name(j, cells(j, top, summary.index(name), len(name)), 'card',
                                               name == 'release-check') for name in names)
    j.observe('inline-transcript', found, f'{label}: collapsed card directly above its message with exact names and hint')
    j.keys(CTRL_O, 'Ctrl+O expands activation cards')
    header = title + '  (ctrl+o to collapse)'
    j.wait(lambda: header in j.rows() and 'Tool output: expanded' in j.view(), label + ' expand notice')
    j.settle(.2)
    j.snap(label + ' expanded')
    rows = j.rows()
    top = max(y for y, line in enumerate(rows) if line == header)
    name_width = min(28, max(map(len, names)))
    status_width = max(8, *(len(status) for status, _ in details.values()))
    if plain:
        j.observe('inline-transcript', plain_row(j, top), f'{label}: expanded header contains no SGR')
    for i, (name, (status, filled)) in enumerate(details.items(), 1):
        y = top + i
        branch = '   └ ' if i == len(names) else '   ├ '
        visible = name if len(name) <= name_width else name[:name_width - 1] + '…'
        meter = '━' * filled + ('─' if plain else '━') * (6 - filled)
        prefix = f'{branch}{visible:<{name_width}}  {meter}  {status:<{status_width}}  '
        location = str(j.skill_path(name))
        path = rows[y][len(prefix):]
        fits = rows[y].startswith(prefix) and path.endswith(f'/{name}/SKILL.md') and (
            path == location or (path.startswith('…/') and location.endswith(path[1:])))
        if plain:
            style = plain_row(j, y)
        else:
            manual = name == 'release-check'
            style = styled_name(j, cells(j, y, 5, len(visible)), 'card', manual)
            if 'COLORTERM' in j.env:
                colors = (WARM_METER if manual else COOL_METER)[:filled] + ['2c333e'] * (6 - filled)
                style = style and [c.fg for c in cells(j, y, 7 + name_width, 6)] == colors
        j.observe('inline-transcript', fits and style,
                  f'{label}: row {i} aligns {visible}, {filled}/6 meter, {status} and the single-line path')
    j.observe('inline-transcript', bubble in rows and rows.index(bubble) > top + len(names)
              and not any(rows[top + len(names) + 1:rows.index(bubble)]),
              f'{label}: no detail wraps below the tree')
    j.keys(CTRL_O, 'Ctrl+O collapses activation cards')
    j.wait(lambda: summary in j.rows() and header not in j.rows(), label + ' restored')


def mixed_card(j, profile):
    # Change real files only after discovery. Pi still offers the same commands to the user.
    for name, body in [('log-analyzer', ''), ('temp-guide', 'x' * (129 * 1024))]:
        path = j.skill_path(name)
        path.write_text(path.read_text().split('---\n\n')[0] + '---\n\n' + body)
    j.skill_path('report-gen').unlink()
    expected = {'log-analyzer': ('0 B', 0), 'release-check': ('63 B', 1),
                'temp-guide': ('⚠ 129.0 KB', 6), 'report-gen': ('✕ unreadable', 0)}
    prompt = ' '.join('$' + name for name in expected)
    before = len(j.activations())
    j.submit_and_settle(prompt, label=profile + ' mixed status')
    entries = j.activations()[before:]
    j.observe('inline-runtime', len(entries) == 1 and [
        (s['name'], s['status'], s['bytes']) for s in entries[0]['skills']
    ] == [('log-analyzer', 'loaded', 0), ('release-check', 'loaded', 63),
          ('temp-guide', 'omitted', 129 * 1024), ('report-gen', 'unreadable', 0)],
        f'{profile}: snapshot records empty, manual, over-budget and missing files in order')
    bubble = ' > ' + prompt if 'NO_COLOR' in j.env else ' ▎ > ' + prompt.replace('$', '')
    check_card(j, profile + ' mixed card', bubble, expected)
    j.write_skills()


def manual_card(j, profile):
    prompt = '$release-check $log-analyzer'
    requests = j.submit_and_settle(prompt, label=profile + ' warm and cool')
    j.observe('inline-runtime', requests and j.last_user_text(requests[-1]) == j.expected_injection(
        ['release-check', 'log-analyzer'], prompt), f'{profile}: explicit manual skill is injected before log-analyzer')
    bubble = ' > ' + prompt if 'NO_COLOR' in j.env else ' ▎ > release-check log-analyzer'
    check_card(j, profile + ' warm and cool', bubble, {'release-check': ('63 B', 6), 'log-analyzer': ('55 B', 5)})


def check_fallbacks(j):
    long_name = 'prism-card-with-a-truncated-skill-name'
    path = j.skill_path(long_name)
    path.parent.mkdir()
    path.write_text(f'---\nname: {long_name}\ndescription: Exercise name clipping.\n---\n\nABC\n')
    del j.env['COLORTERM']
    j.start_antigravity()
    query(j, '$', TAB, '256color menu')
    j.observe('inline-composer', styled_name(j, j.cells_of('log-analyzer', '^ > '), 'composer'),
              '256color composer keeps the italic, underlined mention')
    j.clear_editor()
    manual_card(j, '256color')
    j.submit_and_settle('$' + long_name, label='256color long skill')
    check_card(j, '256color long name', ' ▎ > ' + long_name, {long_name: ('3 B', 6)})
    j.observe('inline-transcript', styled_name(j, j.cells_of('release-check', '^ ▎ > '), 'sent')
              and all(s in j.raw for s in (b'\x1b[38;5;', b'\x1b[4m', b'\x1b[24m')) and b'\x1b[58;2;' not in j.raw,
              '256color uses indexed ink and standard underline without RGB underline sequences')
    j.stop()

    path.unlink()
    j.env.update(COLORTERM='truecolor', NO_COLOR='1')
    j.start_antigravity()
    query(j, '$', ENTER, 'NO_COLOR menu')
    j.type_text('$')
    j.wait(j.has_pending_menu, 'NO_COLOR suggestions')
    menu_frame(j, MENU, 0, 'NO_COLOR scopes')
    j.keys(b'\x1b[B', 'Select the manual skill in plain text')
    j.settle()
    j.resize(39)
    menu_frame(j, MENU, 1, 'NO_COLOR clipped menu')
    j.resize(140)
    j.clear_editor()
    j.command('/inline-skills style chip')
    j.settle()
    j.type_text('$release-check $log-analyzer 尾')
    check_bar(j, 'release-check (manual)  ·  log-analyzer', 'NO_COLOR bar')
    draft = ' > $release-check $log-analyzer 尾'
    j.observe('inline-config', draft in j.rows() and plain_row(j, j.rows().index(draft)),
              'NO_COLOR suppresses chip styling and keeps both literal sigils')
    j.resize(24)
    check_bar(j, '2 ski…', 'NO_COLOR compact bar')
    j.resize(140)
    j.clear_editor()
    manual_card(j, 'NO_COLOR')
    mixed_card(j, 'NO_COLOR')
    j.stop()
