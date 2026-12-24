#!/usr/bin/env -S conda run --no-capture-output -n codex-py312 python
"""Real CLI/PTY acceptance for inline-skills on stock Pi 1.11.0.

Only the model boundary is substituted (fauxProvider via test-support/terminal/model-provider.ts);
packaging, installation, skill discovery, editor, transcript, session storage and resume are real.
"""
import argparse
import json
import re
import shutil
import sys
import time
import traceback

from inline_journey import (ALT_ENTER, BACKSPACE, CTRL_O, ENTER, ESC, EVIDENCE_ROOT, LEFT, PACKAGES, SKILLS, TAB,
                            InlineJourney)
from antigravity import (check_active_bar, check_card, check_fallbacks, check_menu, manual_card, mixed_card, query,
                         styled_name)
from file_collision import BODY_MARKER, FILE_DRAFT, MANUAL_DRAFT, install_collision_fixture, pick_colliding_file
from pi_host_journey import verify_editor_inputs, verify_tree_leaf

THEMES = {
    'antigravity-ui': {'theme': 'antigravity-pi'},
    'codex-ui': {'theme': 'codex-pi', 'prompt': '›', 'mdCodeHex': '63a8f8', 'bar': '◆ will load', 'sep': ' · '},
    'claude-code-ui': {'theme': 'claude-code', 'prompt': '❯', 'mdCodeHex': 'f2a885', 'bar': '⎿ will load', 'sep': ', '},
}
MULTI = '先用$log-analyzer分析，再用$report-gen总结'
BOLD = '只用 $log-analyzer 检查 **加粗**'


def resolve_theme_color(name, token):
    data = json.loads((PACKAGES[name] / 'themes' / f'{THEMES[name]["theme"]}.json').read_text())
    value = data['colors'][token]
    while not value.startswith('#'):
        value = data['vars'][value]
    return value.lstrip('#').lower()


# ---------------------------------------------------------------------------
# Shared journeys
# ---------------------------------------------------------------------------

def submit_multi_and_check_injection(j, feature_prefix='inline'):
    """Submit the CJK multi-skill prompt and verify the exact model payload and session persistence."""
    before_activations = len(j.activations())
    requests = j.submit_and_settle(MULTI, label='multi-skill CJK prompt')
    payload = j.last_user_text(requests[-1]) if requests else ''
    j.observe(f'{feature_prefix}-runtime', payload == j.expected_injection(['log-analyzer', 'report-gen'], MULTI),
              'Model receives log-analyzer then report-gen <skill> blocks (location + References line + body) before the untouched prompt')
    activations = j.activations()[before_activations:]
    j.observe(f'{feature_prefix}-runtime', len(activations) == 1
              and [s['name'] for s in activations[0]['skills']] == ['log-analyzer', 'report-gen']
              and all(s['status'] == 'loaded' for s in activations[0]['skills']),
              'Session records one activation snapshot listing both skills as loaded')
    stored = [e for e in j.session_entries() if e.get('type') == 'message' and e['message']['role'] == 'user']
    stored_text = j.user_texts([stored[-1]['message']])[0] if stored else ''
    j.observe(f'{feature_prefix}-transcript', stored_text == MULTI,
              'The persisted user message text is exactly what the user typed (no rewriting)')
    return requests


def card_above_bubble(j, card_pattern, bubble_text, label):
    rows = j.rows()
    bubble = max((y for y, row in enumerate(rows) if bubble_text in row and '[user]' not in row), default=None)
    card = max((y for y, row in enumerate(rows) if re.search(card_pattern, row) and (bubble is None or y < bubble)),
               default=None)
    between = rows[card + 1:bubble] if bubble is not None and card is not None else []
    # Only blank spacing or the card's own continuation rows may separate the card from the bubble.
    ok = (bubble is not None and card is not None and bubble - card <= 6
          and all(not row.strip() or '⎿' in row or 'to expand' in row for row in between))
    j.observe('inline-transcript', ok, f'{label}: activation card renders directly above the user bubble')
    return card, bubble


def check_bold_message(j, mdcode_fg, feature='inline-transcript'):
    j.submit_and_settle(BOLD, label='bold prompt')
    row = next((r for r in reversed(j.rows()) if '只用 $log-analyzer 检查' in r), '')
    bold_cells = j.cells_of('加粗', '只用 \\$log-analyzer 检查')
    j.observe(feature, row.rstrip().endswith('只用 $log-analyzer 检查 加粗') and '**' not in row
              and bool(bold_cells) and all(c.bold for c in bold_cells),
              'Mention keeps its $ and trailing **bold** renders bold (no inline-LaTeX corruption)')
    mention_fg = j.fg_of('$log-analyzer', '只用 \\$log-analyzer 检查')
    j.observe(feature, mention_fg == {mdcode_fg},
              f'Transcript mention renders in mdCode ({mdcode_fg}); observed {sorted(mention_fg)}')


def check_multi_render(j, mdcode_fg):
    row = next((r for r in reversed(j.rows()) if '先用$log-analyzer分析' in r and '[user]' not in r), '')
    j.observe('inline-transcript', MULTI in row,
              f'CJK prose with two mentions renders intact in the transcript: {row.strip()!r}')
    j.observe('inline-transcript', j.fg_of('$report-gen', '先用\\$log-analyzer分析') == {mdcode_fg},
              'Both transcript mentions use the mdCode colour')


def draft_paint(j, marker, name, expected_fg, label):
    """Fg colour of `$name` in the composer row identified by `marker` versus surrounding draft text."""
    mention = j.fg_of('$' + name, re.escape(marker))
    plain = j.fg_of(marker.split(' ')[0], re.escape(marker))
    j.observe('inline-composer', mention == {expected_fg} and plain != {expected_fg},
              f'{label}: draft ${name} painted {expected_fg} (observed {sorted(mention)}, plain text {sorted(plain)})')


# ---------------------------------------------------------------------------
# Stock case
# ---------------------------------------------------------------------------

def verify_file_collision(j):
    pick_colliding_file(j)
    for prompt, count in ((FILE_DRAFT, 0), (MANUAL_DRAFT, 1)):
        requests = j.submit_and_settle('' if prompt == FILE_DRAFT else prompt, label=f'collision: {prompt}')
        users = j.user_texts([entry['message'] for entry in j.session_entries() if entry['type'] == 'message'])
        activations = j.activations()
        j.observe('inline-runtime', len(requests) == 1 and json.dumps(requests[0]).count(BODY_MARKER) == count
                  and j.last_user_text(requests[0]).endswith(prompt),
                  f'{prompt}: one model request with {count} tiny-audit bodies')
        j.observe('inline-transcript', users[-1:] == [prompt] and len(activations) == count
                  and (not count or [s['name'] for s in activations[0]['skills']] == ['tiny-audit']),
                  f'{prompt}: unchanged user text and {count} activation records')


def verify_rapid_accept(j):
    before = len(j.requests())
    j.keys(b'alpha -old next' + LEFT * len('-old next') + b'$rep', 'Open a skill query before a word fragment')
    j.wait(lambda: any(row.strip().startswith('→ $report-gen ') for row in j.rows()),
           'Mid-word $report-gen selected', seconds=6)
    j.keys(b'o' + TAB, 'Extend the prefix and accept in the same PTY write')
    j.wait(lambda: not j.has_pending_menu() and 'alpha $' in j.view(), 'Rapid Tab accepted', seconds=5)
    j.observe('inline-autocomplete', j.editor_line('alpha').strip() == 'alpha $report-gen next'
              and len(j.requests()) == before, 'Rapid Tab replaces the word once and preserves the following text')
    j.clear_editor()


def stock_case(j):
    j.install_packages(['inline-skills'])
    install_collision_fixture(j.root)
    j.start()
    commands = [e['data'] for e in j.records() if e['type'] == 'commands'][-1]
    names = [c['name'] for c in commands]
    j.check('inline-skills' in names and all(f'skill:{n}' in names for n in (*SKILLS, 'tiny-audit')),
            'Pi registers /inline-skills and a /skill:<name> command for every fixture skill')
    themes = [e['data'] for e in j.records() if e['type'] == 'themes'][-1]
    external = [t for t in themes if t['name'] not in ('dark', 'light')]
    j.observe('inline-lifecycle', external == [], f'inline-skills ships no theme; only built-in themes are discovered ({external})')

    verify_editor_inputs(j, '')
    verify_rapid_accept(j)
    verify_file_collision(j)

    # -- autocomplete at an arbitrary cursor position; Enter inserts without submitting --
    baseline = len(j.requests())
    j.type_text('alpha  omega')
    j.keys(LEFT * 6, 'move cursor between the two spaces')
    j.type_text('$rep')
    j.observe('inline-autocomplete', j.wait_quiet(lambda: j.menu_visible('$report-gen'), 'mid-line menu'),
              'Typing $rep in the middle of a line opens the skill menu')
    j.keys(ENTER, 'Enter accepts the highlighted skill')
    j.settle(.6)
    j.snap('mid-line accepted')
    j.observe('inline-autocomplete', j.editor_line('alpha').strip() == 'alpha $report-gen omega'
              and len(j.requests()) == baseline and not j.has_pending_menu(),
              f'Enter inserts $report-gen inline and does not submit: {j.editor_line("alpha").strip()!r}')
    j.keys(b'\x05', 'Ctrl+E to end of line')
    j.type_text(' $lo')
    j.wait_quiet(lambda: j.menu_visible('$log-analyzer'), 'end-of-line menu')
    j.keys(TAB, 'Tab accepts the skill')
    j.settle(.6)
    bar = next((r for r in j.rows() if r.strip().startswith('skills:')), '')
    j.observe('inline-composer', bar.strip() == 'skills: report-gen, log-analyzer',
              f'Stock bar below the editor lists skills in draft order: {bar.strip()!r}')
    requests = j.submit_and_settle('', label='submit two-skill ASCII draft')
    j.observe('inline-runtime', bool(requests) and j.last_user_text(requests[-1]) ==
              j.expected_injection(['report-gen', 'log-analyzer'], 'alpha $report-gen omega $log-analyzer'),
              'Two inline mentions inject two blocks in first-appearance order')

    # -- fullwidth and IME sigils normalise to $ --
    for sigil in ('＄', '￥'):
        count = len(j.requests())
        j.type_text(sigil + 'lo')
        opened = j.wait_quiet(lambda: j.menu_visible('$log-analyzer'), f'{sigil} menu')
        j.keys(ENTER, f'Enter accepts {sigil} completion')
        j.settle(.6)
        line = j.editor_line('$log-analyzer').strip()
        j.observe('inline-autocomplete', opened and line == '$log-analyzer' and len(j.requests()) == count,
                  f'{sigil}lo opens the menu and Enter inserts ASCII $log-analyzer without submitting: {line!r}')
        j.clear_editor()

    # -- CJK prose trigger, Backspace re-trigger, Esc suppression --
    j.type_text('先用$lo', per_char=True)
    j.observe('inline-cjk', j.wait_quiet(lambda: j.menu_visible('$log-analyzer'), 'CJK menu'),
              '$lo directly after Han characters opens the menu')
    j.keys(TAB, 'Tab accepts')
    j.settle(.5)
    j.observe('inline-cjk', j.editor_line('先用').strip() == '先用$log-analyzer',
              f'Accepted completion follows Han text: {j.editor_line("先用").strip()!r}')
    j.clear_editor()
    j.type_text('先用$log-analyzer', per_char=True)
    j.settle(.6)
    j.observe('inline-cjk', not j.has_pending_menu(), 'An exact unique match keeps the menu closed')
    j.keys(BACKSPACE, 'Backspace from exact match')
    j.observe('inline-cjk', j.wait_quiet(lambda: j.menu_visible('$log-analyzer'), 'Backspace re-trigger'),
              'Backspace to 先用$log-analyze re-opens the menu')
    j.keys(ESC, 'Esc closes the menu')
    j.settle(.6)
    j.snap('CJK partial query after Esc')
    closed = not j.has_pending_menu()
    j.keys(BACKSPACE, 'Backspace after Esc')
    j.settle(.8)
    j.snap('CJK partial query Backspace after Esc')
    j.observe('inline-cjk', closed and not j.has_pending_menu() and j.editor_line('先用').strip() == '先用$log-analyz',
              'Esc on 先用$log-analyze closes the menu and the next Backspace (先用$log-analyz) does not re-open it')
    j.clear_editor()
    j.type_text('再用$', per_char=True)
    j.wait_quiet(lambda: j.menu_visible('$log-analyzer'), 'CJK empty query menu')
    j.keys(ESC, 'Esc right after the sigil')
    j.settle(.6)
    closed = not j.has_pending_menu()
    j.type_text('l')
    j.settle(.8)
    j.snap('CJK empty query typed after Esc')
    j.observe('inline-cjk', closed and not j.has_pending_menu(),
              'Esc on 再用$ closes the menu and typing l does not re-open it')
    j.clear_editor()

    # -- submission, injection, card above bubble, transcript rendering --
    submit_multi_and_check_injection(j)
    card_above_bubble(j, r'\[skills\] log-analyzer, report-gen', MULTI, 'Stock live')
    card_row = next((r for r in j.rows() if '[skills] log-analyzer, report-gen' in r), '')
    j.observe('inline-transcript', card_row.strip() == '[skills] log-analyzer, report-gen (ctrl+o to expand)',
              f'Native card shows [skills] label, names and a single-spaced expand hint: {card_row.strip()!r}')
    j.keys(CTRL_O, 'Ctrl+O expands the card')
    j.settle(.6)
    j.snap('stock card expanded')
    flat = ''.join(j.view().split())
    j.observe('inline-transcript', '$log-analyzer' in j.view() and str(j.skill_path('log-analyzer')) in flat
              and 'collapse)' in j.view(),
              'Ctrl+O reveals each $skill with its SKILL.md location and size')
    mdcode = j.fg_of('$log-analyzer', r'^\s*\$log-analyzer\s*$')
    mdcode = next(iter(mdcode)) if len(mdcode) == 1 else None
    j.observe('inline-transcript', mdcode not in (None, 'default'), f'Expanded card paints names with mdCode ({mdcode})')
    j.keys(CTRL_O, 'Ctrl+O collapses the card')
    j.settle(.6)
    check_multi_render(j, mdcode)
    check_bold_message(j, mdcode)

    # -- composer painting --
    j.type_text('检查 $log-analyzer 和 $PATH')
    j.settle(.5)
    draft_paint(j, '检查 $log-analyzer 和', 'log-analyzer', mdcode, 'Stock fg')
    path_fg = j.fg_of('$PATH', '检查')
    j.observe('inline-false-positive', mdcode not in path_fg, '$PATH in the draft is not painted')
    j.clear_editor()

    # -- false positives in drafts --
    samples = {
        'env and money': 'echo $PATH costs $100',
        'url': 'see https://x.com/中$log-analyzer now',
        'inline code': 'run `$log-analyzer` literally',
        'escaped': 'escape \\$log-analyzer here',
        'bash draft': '!echo $log-analyzer',
    }
    for label, text in samples.items():
        j.type_text(text)
        j.settle(.6)
        bar = [r for r in j.rows() if r.strip().startswith('skills:')]
        painted = mdcode in j.fg_of('log-analyzer', re.escape(text[:6])) if 'log-analyzer' in text else False
        j.observe('inline-false-positive', not bar and not painted and not j.has_pending_menu(),
                  f'{label} draft {text!r}: no bar, no paint, no menu')
        j.clear_editor()
    j.paste('fenced\n```\n$log-analyzer\n```', 'paste fenced block draft')
    j.settle(.6)
    bar = [r for r in j.rows() if r.strip().startswith('skills:')]
    j.observe('inline-false-positive', not bar and mdcode not in j.fg_of('$log-analyzer', r'^\s*\$log-analyzer\s*$'),
              'Fenced code block draft: no bar and no paint')
    j.clear_editor()
    negative = 'price $100 path $PATH url https://x.com/中$log-analyzer esc \\$log-analyzer code `$log-analyzer`\n```\n$report-gen\n```'
    before_act = len(j.activations())
    requests = j.submit_and_settle(negative, paste=True, label='false-positive prompt')
    j.observe('inline-false-positive', bool(requests) and '<skill' not in j.last_user_text(requests[-1])
              and len(j.activations()) == before_act,
              'Submitting $100, $PATH, URL, escaped, inline-code and fenced mentions activates nothing')

    # -- dedupe, mixed /skill:, manual-only skill --
    requests = j.submit_and_settle('$log-analyzer 然后 $report-gen 再 $log-analyzer', label='duplicate mentions')
    j.observe('inline-runtime', j.last_user_text(requests[-1]) == j.expected_injection(
        ['log-analyzer', 'report-gen'], '$log-analyzer 然后 $report-gen 再 $log-analyzer'),
        'Repeated mentions inject each skill once in first-appearance order')
    requests = j.submit_and_settle('/skill:report-gen 然后 $log-analyzer 和 $report-gen', label='mixed native and inline')
    text = j.last_user_text(requests[-1])
    j.observe('inline-runtime', text.count('<skill name="report-gen"') == 1 and text.count('<skill name="log-analyzer"') == 1
              and 'LOG-ANALYZER-BODY' in text and 'REPORT-GEN-BODY' in text,
              'Mixed /skill:report-gen ... $log-analyzer $report-gen loads each skill exactly once')
    j.type_text('$rel')
    j.wait_quiet(lambda: j.menu_visible('$release-check'), 'manual menu')
    menu_row = next((r for r in j.rows() if '$release-check' in r and '[user]' in r), '')
    j.observe('inline-autocomplete', 'manual' in menu_row, f'Manual-only skill is tagged in the menu: {menu_row.strip()!r}')
    j.keys(TAB, 'accept manual skill')
    j.settle(.5)
    bar = next((r for r in j.rows() if r.strip().startswith('skills:')), '')
    j.observe('inline-composer', 'release-check (manual)' in bar, f'Bar marks manual-only skills: {bar.strip()!r}')
    requests = j.submit_and_settle('发布前检查', label='manual-only skill')
    j.observe('inline-runtime', j.last_user_text(requests[-1]) ==
              j.expected_injection(['release-check'], '$release-check 发布前检查'),
              'disable-model-invocation skill still injects when mentioned inline')

    # -- queued steer and follow-up prompts --
    streaming = {'reply': 'Streaming inline proof. ' * 1800}
    (j.root / 'plan.json').write_text(json.dumps(streaming))
    before = len(j.records())
    j.keys('开始流式'.encode() + ENTER, 'start a long stream')
    j.wait(lambda: any(e['type'] == 'agent_start' for e in j.records()[before:]) and 'Streaming inline proof' in j.view(),
           'stream visible')
    (j.root / 'plan.json').write_text(json.dumps({'reply': 'QUEUE-DONE'}))
    j.keys('$report-gen 插队'.encode(), 'type steer draft')
    j.settle(.4)
    j.keys(ENTER, 'Enter queues a steer message')
    j.settle(.4)
    j.keys('$log-analyzer 跟进'.encode(), 'type follow-up draft')
    j.settle(.4)
    j.keys(ALT_ENTER, 'Alt+Enter queues a follow-up')

    def delivered():
        texts = [t for messages in j.requests() for t in j.user_texts(messages)]
        return any(t.endswith('插队') for t in texts) and any(t.endswith('跟进') for t in texts)
    j.wait(delivered, 'queued prompts delivered', seconds=60)
    j.wait(lambda: any(e['type'] == 'agent_settled' for e in j.records()[before:]) and not j.has_pending_menu(),
           'queue settled', seconds=60)
    j.settle(1)
    texts = [t for t in j.user_texts(j.requests()[-1])]
    steer = next((t for t in texts if t.endswith('插队')), '')
    follow = next((t for t in texts if t.endswith('跟进')), '')
    j.observe('inline-runtime', steer == j.expected_injection(['report-gen'], '$report-gen 插队'),
              'Queued steer prompt carries its $report-gen block')
    j.observe('inline-runtime', follow == j.expected_injection(['log-analyzer'], '$log-analyzer 跟进'),
              'Queued follow-up prompt carries its $log-analyzer block')

    # -- configuration command --
    j.command('/inline-skills status')
    j.settle(.8)
    j.observe('inline-config', 'inline-skills v0.1.0 | style=fg bar=true cjk=true | skills=5' in j.view(),
              '/inline-skills status reports version, style, bar, cjk and skill count')
    j.command('/inline-skills style chip')
    j.settle(.5)
    j.type_text('样式 $log-analyzer 后缀')
    j.settle(.5)
    chip_bg = j.bg_of('$log-analyzer', '样式')
    after = j.cell_after('$log-analyzer', '样式')
    before_cell = j.cell_before('$log-analyzer', '样式')
    j.observe('inline-config', len(chip_bg) == 1 and chip_bg != {'default'} and after is not None
              and before_cell is not None and after.bg == before_cell.bg,
              f'style chip paints a background chip and restores the surface after it ({chip_bg})')
    j.clear_editor()
    j.command('/inline-skills style none')
    j.settle(.5)
    j.type_text('样式 $log-analyzer 后缀')
    j.settle(.5)
    j.observe('inline-config', j.fg_of('$log-analyzer', '样式') == j.fg_of('后缀', '样式'),
              'style none leaves the mention unpainted')
    j.clear_editor()
    j.command('/inline-skills style fg')
    j.command('/inline-skills bar off')
    j.settle(.5)
    j.type_text('样式 $log-analyzer 后缀')
    j.settle(.5)
    j.observe('inline-config', not any(r.strip().startswith('skills:') for r in j.rows()), 'bar off hides the bar')
    j.clear_editor()
    j.command('/inline-skills bar on')
    j.command('/inline-skills cjk off')
    j.settle(.5)
    j.type_text('先用$lo', per_char=True)
    j.settle(1)
    cjk_off_menu = j.has_pending_menu()
    j.clear_editor()
    j.command('/inline-skills cjk on')
    j.settle(.5)
    j.type_text('先用$lo', per_char=True)
    cjk_on_menu = j.wait_quiet(lambda: j.menu_visible('$log-analyzer'), 'CJK on menu')
    j.observe('inline-config', not cjk_off_menu and cjk_on_menu, 'cjk off disables the Han-adjacent trigger; cjk on restores it')
    j.clear_editor()

    # -- narrow terminal --
    j.type_text('窄 $log-analyzer 和 $report-gen')
    j.resize(40)
    j.settle(.8)
    j.snap('narrow 40')
    compact = [r.strip() for r in j.rows() if r.strip() == '2 skills']
    j.observe('inline-config', bool(compact) and not any('skills:' in r for r in j.rows())
              and j.fg_of('$report-gen', '窄') == {mdcode},
              '40 columns: compact "2 skills" bar and the draft stays painted')
    j.resize(20)
    j.settle(.8)
    j.snap('narrow 20')
    j.observe('inline-config', not any('skills' in r for r in j.rows()[-8:] if '$' not in r),
              '20 columns: the bar disappears without breaking the editor')
    j.resize(140)
    j.settle(.8)
    j.clear_editor()

    # -- resume and fork after the SKILL.md is deleted --
    j.submit_and_settle('$temp-guide 记住这个', label='temp-guide prompt')
    session_files = sorted((j.root / 'sessions').rglob('*.jsonl'), key=lambda p: p.stat().st_mtime)
    original_session = session_files[-1]
    j.stop()
    j.skill_path('temp-guide').unlink()
    j.start(['--continue'])
    j.settle(1)
    card_above_bubble(j, r'\[skill\] temp-guide', '$temp-guide 记住这个', 'Stock after resume')
    j.keys(CTRL_O, 'Ctrl+O expands the resumed card')
    j.settle(.6)
    j.observe('inline-transcript', str(j.skill_path('temp-guide')) in ''.join(j.view().split()),
              'Ctrl+O expands the resumed card with the snapshot location')
    j.keys(CTRL_O, 'collapse')
    j.settle(.4)
    requests = j.submit_and_settle('继续分析', label='resumed prompt')
    texts = j.user_texts(requests[-1])
    j.observe('inline-runtime', j.expected_injection(['temp-guide'], '$temp-guide 记住这个') in texts
              and j.expected_injection(['log-analyzer', 'report-gen'], MULTI) in texts,
              'Resumed session re-injects earlier snapshots even though temp-guide/SKILL.md was deleted')
    j.stop()
    j.start(['--fork', str(original_session)])
    j.settle(1)
    requests = j.submit_and_settle('分叉后继续', label='forked prompt')
    texts = j.user_texts(requests[-1])
    newest = sorted((j.root / 'sessions').rglob('*.jsonl'), key=lambda p: p.stat().st_mtime)[-1]
    j.observe('inline-runtime', newest != original_session
              and j.expected_injection(['temp-guide'], '$temp-guide 记住这个') in texts,
              'Forked session keeps the deleted skill snapshot in model context')
    j.stop()
    j.start()
    verify_tree_leaf(j, '$log-analyzer tree-leaf-180', '', 'LOG-ANALYZER-BODY')
    j.stop()


# ---------------------------------------------------------------------------
# NO_COLOR case
# ---------------------------------------------------------------------------

def nocolor_case(j):
    j.install_packages(['inline-skills'])
    j.env['NO_COLOR'] = '1'
    j.start()
    for paint in ('fg', 'chip'):
        j.command(f'/inline-skills style {paint}')
        j.settle(.5)
        j.type_text('无色 $log-analyzer 后缀')
        j.settle(.6)
        mention = j.cells_of('$log-analyzer', '无色')
        plain = j.cells_of('后缀', '无色')
        styles = {(c.fg, c.bg, c.bold, c.reverse) for c in mention}
        j.observe('inline-config', bool(mention) and styles == {(c.fg, c.bg, c.bold, c.reverse) for c in plain},
                  f'NO_COLOR=1 with style {paint}: mention cells keep the plain draft style {sorted(styles)}')
        bar = next((r for r in j.rows() if r.strip().startswith('skills:')), '')
        j.observe('inline-config', bar.strip() == 'skills: log-analyzer', f'NO_COLOR keeps the textual bar: {bar.strip()!r}')
        j.clear_editor()
    j.stop()


# ---------------------------------------------------------------------------
# Duplicate installation
# ---------------------------------------------------------------------------

def duplicate_case(j):
    j.install_packages(['inline-skills'])
    copy = j.extract_copy('inline-skills', 'second')
    j.start(['-e', str(copy / 'dist/index.js')])
    j.settle(1)
    commands = [e['data'] for e in j.records() if e['type'] == 'commands'][-1]
    j.observe('inline-duplicate', [c['name'] for c in commands].count('inline-skills') == 1,
              'Only one /inline-skills command is registered')
    warnings = [r for r in j.rows() if 'Duplicate inline-skills extension detected' in r]
    j.observe('inline-duplicate', len(warnings) == 1, f'Exactly one duplicate warning is shown ({len(warnings)})')
    j.type_text('重复 $lo')
    j.wait_quiet(lambda: j.menu_visible('$log-analyzer'), 'duplicate menu')
    items = [r for r in j.rows() if '$log-analyzer' in r and '[user]' in r]
    j.observe('inline-duplicate', len(items) == 1, f'The menu lists $log-analyzer once ({len(items)})')
    j.keys(TAB, 'accept')
    j.settle(.5)
    bars = [r for r in j.rows() if r.strip().startswith('skills:')]
    j.observe('inline-duplicate', len(bars) == 1, f'One active-skill bar ({len(bars)})')
    requests = j.submit_and_settle('', label='duplicate submit')
    text = j.last_user_text(requests[-1])
    j.observe('inline-duplicate', text == j.expected_injection(['log-analyzer'], '重复 $log-analyzer'),
              'The model receives a single log-analyzer block')
    j.observe('inline-duplicate', len(j.activations()) == 1, 'One activation entry per message')
    j.stop()


# ---------------------------------------------------------------------------
# Theme bridge cases
# ---------------------------------------------------------------------------

def theme_case(j, theme_package, order):
    spec = THEMES[theme_package]
    md_hex = resolve_theme_color(theme_package, 'mdCode')
    j.check(md_hex == spec['mdCodeHex'], f'{theme_package} theme mdCode is #{spec["mdCodeHex"]}')
    selected_hex = resolve_theme_color(theme_package, 'selectedBg')
    names = [theme_package, 'inline-skills'] if order == 'theme-first' else ['inline-skills', theme_package]
    installed = j.install_packages(names)
    j.start()
    themes = [e['data'] for e in j.records() if e['type'] == 'themes'][-1]
    j.observe('inline-theme-bridge', [t['name'] for t in themes if t['name'] not in ('dark', 'light')] == [spec['theme']],
              f'{order}: only the {spec["theme"]} theme is discovered')
    tag = f'{theme_package}/{order}'

    baseline = len(j.requests())
    j.type_text('主题 $lo')
    j.observe('inline-theme-bridge', j.wait_quiet(lambda: j.menu_visible('$log-analyzer'), 'theme menu'),
              f'{tag}: $lo opens the skill menu inside the theme editor')
    j.keys(ENTER, 'Enter accepts')
    j.settle(.5)
    j.type_text('和 $report-gen 尾')
    j.settle(.6)
    j.snap(f'{tag} draft')
    line = j.editor_line('主题 $log-analyzer')
    j.observe('inline-theme-bridge', line.lstrip().startswith(spec['prompt']) and len(j.requests()) == baseline,
              f'{tag}: the theme composer ({spec["prompt"]}) is kept and Enter did not submit: {line.strip()!r}')
    draft_paint(j, '主题 $log-analyzer', 'log-analyzer', md_hex, tag)
    bar = next((r for r in j.rows() if spec['bar'] in r), '')
    expected_bar = f'{spec["bar"]}  log-analyzer{spec["sep"]}report-gen'
    j.observe('inline-theme-bridge', bar.strip() == expected_bar, f'{tag}: bar reads {expected_bar!r}: {bar.strip()!r}')

    j.command('/inline-skills style chip')
    j.settle(.4)
    j.type_text('芯片 $log-analyzer 尾')
    j.settle(.6)
    chip = j.bg_of('$log-analyzer', '芯片')
    after = j.cell_after('$log-analyzer', '芯片')
    before_cell = j.cell_before('$log-analyzer', '芯片')
    j.observe('inline-theme-bridge', chip == {selected_hex} and after is not None and before_cell is not None
              and after.bg == before_cell.bg,
              f'{tag}: chip uses selectedBg #{selected_hex} and restores the composer surface '
              f'(chip {sorted(chip)}, before {getattr(before_cell, "bg", None)}, after {getattr(after, "bg", None)})')
    j.clear_editor()
    j.command('/inline-skills style fg')
    j.settle(.4)

    j.type_text('先用$lo', per_char=True)
    j.observe('inline-theme-bridge', j.wait_quiet(lambda: j.menu_visible('$log-analyzer'), 'theme CJK menu'),
              f'{tag}: Han-adjacent $lo opens the menu in the theme editor')
    j.clear_editor()

    submit_multi_and_check_injection(j)
    if theme_package == 'codex-ui':
        card_pattern = r'• Loaded 2 skills  log-analyzer · report-gen'
        card_row = next((r for r in j.rows() if re.search(card_pattern, r)), '')
        j.observe('inline-theme-bridge', card_row.strip() == '• Loaded 2 skills  log-analyzer · report-gen  (ctrl+o to expand)',
                  f'{tag}: Codex card summary: {card_row.strip()!r}')
    else:
        card_pattern = r'⏺ Skill\(log-analyzer, report-gen\)'
        detail = next((r for r in j.rows() if '⎿  Loaded 2 skills' in r), '')
        j.observe('inline-theme-bridge', bool(re.fullmatch(r'⎿  Loaded 2 skills · \d+ B  \(ctrl\+o to expand\)', detail.strip())),
                  f'{tag}: Claude card detail: {detail.strip()!r}')
    card_above_bubble(j, card_pattern, '$log-analyzer分析，再用$report-gen总结', tag)
    j.keys(CTRL_O, 'Ctrl+O expands')
    j.settle(.6)
    branch = '└ $log-analyzer' if theme_package == 'codex-ui' else '⎿  $log-analyzer'
    j.observe('inline-theme-bridge', branch in j.view() and '$report-gen' in j.view(),
              f'{tag}: Ctrl+O lists each skill with {branch.split()[0]}')
    j.keys(CTRL_O, 'collapse')
    j.settle(.4)
    check_multi_render(j, md_hex)
    check_bold_message(j, md_hex)
    j.stop()


def antigravity_editor(j):
    check_menu(j)
    check_active_bar(j)

    j.command('/inline-skills style chip')
    j.settle()
    chip_start = len(j.raw)
    j.type_text('芯片 $log-analyzer 尾')
    j.snap('chip surface')
    before = j.cell_before(' log-analyzer', '芯片')
    after = j.cell_after(' log-analyzer', '芯片')
    j.observe('inline-config', ' > 芯片  log-analyzer 尾' in j.rows()
              and j.bg_of(' log-analyzer', '芯片') == {resolve_theme_color('antigravity-ui', 'selectedBg')} == {'26354d'}
              and b'\x1b[49m' in j.raw[chip_start:] and styled_name(j, j.cells_of('log-analyzer', '芯片'), 'composer')
              and before is not None and after is not None and before.bg == after.bg == 'default',
              'style chip applies selectedBg #26354d across the hidden sigil and name, then restores the composer surface')
    j.clear_editor()
    j.command('/inline-skills style none')
    j.settle()
    j.type_text('普通 $log-analyzer 尾')
    j.snap('unstyled mention')
    mention = j.cells_of('$log-analyzer', '普通')
    plain = j.cells_of('普通', r'^ > ')
    j.observe('inline-config', ' > 普通 $log-analyzer 尾' in j.rows() and plain and mention
              and not plain[0].italics and not plain[0].underscore and plain[0].bg == 'default'
              and all(c._replace(data='') == plain[0]._replace(data='') for c in mention),
              'style none keeps the literal $ and uses the surrounding text style for the entire mention')
    j.clear_editor()
    j.command('/inline-skills style fg')
    j.settle()
    query(j, '先用$', ESC, 'Han-adjacent menu')
    j.clear_editor()


def antigravity_strip(j, text, names):
    line = ' ▎ > ' + text
    pattern = '^' + re.escape(line) + r'\s*$'
    matches = j.find_rows(pattern)
    styles = all(styled_name(j, j.cells_of(name, pattern), 'sent') for name in names)
    j.observe('inline-transcript', len(matches) == 1 and styles,
              f'Razor Strip shows {text!r} with italic, underlined #d0e2fb names and no sigils')
    if not matches:
        return
    # Stock Pi reserves one padding column on each side of the Markdown content.
    row = j.screen.buffer[matches[0]]
    gaps = [x for x in range(1, j.screen.columns - 1) if row[x].bg != '232934']
    j.observe('inline-transcript', not gaps,
              f'Razor Strip #232934 covers the rail through column {j.screen.columns - 2} for {text!r}'
              + (f' (first gap at column {gaps[0]})' if gaps else ''))


def antigravity_case(j):
    j.install_packages(j.package_names)
    j.start_antigravity()
    themes = [e['data'] for e in j.records() if e['type'] == 'themes'][-1]
    external = [t['name'] for t in themes if t['name'] not in ('dark', 'light')]
    j.observe('inline-theme-bridge', external == ['antigravity-pi'], 'Only antigravity-pi is discovered as an external theme')
    antigravity_editor(j)
    submit_multi_and_check_injection(j)
    sent_text = '先用log-analyzer分析，再用report-gen总结'
    antigravity_strip(j, sent_text, ['log-analyzer', 'report-gen'])
    body = j.cells_of('分析', '^ ▎ > 先用')
    j.observe('inline-transcript', body and all(c.fg == resolve_theme_color('antigravity-ui', 'userMessageText')
              and not (c.underscore or c.italics) for c in body), 'Ordinary text after a mention restores userMessageText')
    check_card(j, 'CJK', ' ▎ > ' + sent_text, {'log-analyzer': ('55 B', 6), 'report-gen': ('54 B', 6)})
    j.submit_and_settle(BOLD, label='bold prompt')
    antigravity_strip(j, '只用 log-analyzer 检查 加粗', ['log-analyzer'])
    bold = j.cells_of('加粗', r'^ ▎ > 只用 ')
    j.observe('inline-transcript', bool(bold) and all(c.bold for c in bold),
              'Trailing **加粗** renders bold without inline LaTeX corruption')
    check_card(j, 'single', ' ▎ > 只用 log-analyzer 检查 加粗', {'log-analyzer': ('55 B', 6)})
    manual_card(j, 'truecolor')
    mixed_card(j, 'truecolor')
    j.stop()
    check_fallbacks(j)


CASES = {
    'stock': (['inline-skills'], stock_case),
    'nocolor': (['inline-skills'], nocolor_case),
    'duplicate': (['inline-skills'], duplicate_case),
    'codex-theme-first': (['inline-skills', 'codex-ui'], lambda j: theme_case(j, 'codex-ui', 'theme-first')),
    'codex-inline-first': (['inline-skills', 'codex-ui'], lambda j: theme_case(j, 'codex-ui', 'inline-first')),
    'claude-theme-first': (['inline-skills', 'claude-code-ui'], lambda j: theme_case(j, 'claude-code-ui', 'theme-first')),
    'claude-inline-first': (['inline-skills', 'claude-code-ui'], lambda j: theme_case(j, 'claude-code-ui', 'inline-first')),
    'antigravity-theme-first': (['antigravity-ui', 'inline-skills'], antigravity_case),
    'antigravity-inline-first': (['inline-skills', 'antigravity-ui'], antigravity_case),
}


def run_case(name, mode):
    packages, body = CASES[name]
    journey = InlineJourney(mode, f'inline-{name}', packages)
    passed = False
    try:
        body(journey)
        passed = all(a['passed'] for a in journey.assertions)
    except Exception:
        (journey.evidence / 'failure.txt').write_text(traceback.format_exc())
        print(traceback.format_exc(), flush=True)
    finally:
        passed = journey.finish(passed)
    failed = [a for a in journey.assertions if not a['passed']]
    return {'case': name, 'mode': mode, 'passed': passed, 'evidence': str(journey.evidence),
            'assertions': len(journey.assertions), 'failed': failed}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--mode', choices=['regular', 'fullscreen', 'both'], default='both')
    parser.add_argument('--case', action='append', choices=[*CASES, 'all'], default=None)
    args = parser.parse_args()
    cases = list(CASES) if not args.case or 'all' in args.case else args.case
    if any(c == 'stock' or c.startswith('antigravity-') for c in cases) and not (shutil.which('fd') or shutil.which('fdfind')):
        parser.error("Stock and Antigravity cases require 'fd' or 'fdfind' on PATH for file completion.")
    modes = ['regular', 'fullscreen'] if args.mode == 'both' else [args.mode]
    results = [run_case(name, mode) for mode in modes for name in cases]
    EVIDENCE_ROOT.mkdir(parents=True, exist_ok=True)
    summary = EVIDENCE_ROOT / f'summary-{time.time_ns()}.json'
    summary.write_text(json.dumps(results, ensure_ascii=False, indent=2))
    print('\n==== inline-skills verification summary ====')
    for r in results:
        print(f'{"PASS" if r["passed"] else "FAIL"}  {r["case"]:<22} {r["mode"]:<10} '
              f'{r["assertions"] - len(r["failed"])}/{r["assertions"]}  {r["evidence"]}')
        for f in r['failed']:
            print(f'      - [{f.get("feature", "harness")}] {f["assertion"]}')
    print(f'summary: {summary}')
    sys.exit(0 if all(r['passed'] for r in results) else 1)


if __name__ == '__main__':
    main()
