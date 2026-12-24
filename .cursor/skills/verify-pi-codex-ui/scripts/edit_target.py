"""Verify native Edit paths against mounted headings in all three themed CLIs."""
import re


def verify_edit_target(journey, heading):
    workspace = journey.root / 'workspace'
    fallback, exact = workspace / 'a b.txt', workspace / 'a\u3000b.txt'
    width, height = journey.screen.columns, journey.screen.lines
    for target in (fallback, exact):
        stage = 'Fallback spelling' if target == fallback else 'Exact spelling'
        replacement = 'fallback' if target == fallback else 'exact'
        target.write_text('before\n')
        call = {'name': 'edit', 'arguments': {
            'path': exact.name, 'edits': [{'oldText': 'before', 'newText': replacement}],
        }}
        result = journey.request(stage, {'calls': [call]})[-1]
        journey.check(result['toolName'] == 'edit' and not result['isError']
                      and result['result']['details']['patch'].startswith(f'--- {target.name}\n+++ {target.name}\n@@ ')
                      and target.read_bytes() == (replacement + '\n').encode(),
                      f'{stage}: native Edit patch and changed bytes identify {target.name!r}')
        journey.check(not exact.exists() if target == fallback else fallback.read_bytes() == b'fallback\n',
                      f'{stage}: the other path is neither created nor changed')
        for columns in (width, 48):
            if columns != width:
                journey.resize(columns, height)
            journey.snap(f'{stage} at {columns} columns')
            card = journey.view().rsplit(stage, 1)[-1]
            journey.check(stage in journey.view() and re.search(heading.format(re.escape(target.name)), card, re.M),
                          f'{stage}: the {columns}-column Edit heading displays {target.name!r}')
        journey.resize(width, height)
