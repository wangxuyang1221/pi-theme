"""Exercise a displayable large overwrite through the installed theme and stock Pi."""
from pathlib import Path
import re
import subprocess
from tempfile import TemporaryDirectory


def verify_write_rewrite(journey, *, summary, removed_color, added_color, expand_hint='(ctrl+o to expand)'):
    path = journey.root / 'workspace/rewrite.txt'

    def content(prefix):
        # Keep the second line of each nine so both signs fit in the collapsed preview.
        return ''.join(f'{"shared" if i % 9 == 1 else prefix}-{i}\n' for i in range(360))

    old, new = content('old'), content('new')
    path.write_bytes(old.encode())
    call = {'name': 'write', 'arguments': {'path': path.name, 'content': new}}
    event = journey.request('Rewrite 360 lines', {'calls': [call]})[-1]
    written = path.read_bytes()
    journey.check(event['toolName'] == 'write' and not event['isError'] and written == new.encode(),
                  'Large Write succeeds and persists the exact 360-line replacement')
    patch = (event['result'].get('details') or {}).get('codexWrite', {}).get('patch')
    journey.check(isinstance(patch, str) and patch, 'Large Write completion event contains a unified patch')
    with TemporaryDirectory(dir=journey.root) as directory:
        replay = Path(directory) / path.name
        replay.write_bytes(old.encode())
        applied = subprocess.run(['git', 'apply', '-p0'], cwd=directory, input=patch.encode(),
                                 env={**journey.env, 'GIT_CEILING_DIRECTORIES': str(journey.root)},
                                 capture_output=True, timeout=10)
        errors = applied.stderr.decode().strip()
        journey.check(applied.returncode == 0,
                      'git apply -p0 accepts the Large Write event patch' + (f': {errors}' if errors else ''))
        journey.check(replay.read_bytes() == written, 'Replaying the Large Write patch reproduces the exact written bytes')

    def collapsed():
        frame = journey.view()
        preview = frame.partition(summary)[2]
        return expand_hint in preview and 'new-359' not in frame and 'Diff unavailable' not in frame

    def sign_color(pattern):
        for row, line in enumerate(journey.screen.display):
            match = re.search(pattern, line)
            if match:
                return journey.screen.buffer[row][match.start(1)].fg

    def colored_signs():
        return (sign_color(r'\b1\s+(-)\s*old-0\b') == removed_color
                and sign_color(r'\b1\s+(\+)\s*new-0\b') == added_color)

    journey.wait(lambda: collapsed() and colored_signs(), 'Collapsed Large Write with colored diff signs')
    journey.check(collapsed(), 'Collapsed Large Write shows +320/-320 and hides the tail with a diff available')
    journey.check(colored_signs(), 'Collapsed Large Write previews old-0 in red and new-0 in green at their diff signs')
    journey.keys(b'\x0f', 'Expand Large Write')
    journey.wait(lambda: re.search(r'\b360\s+\+\s*new-359\b', journey.view()), 'Expanded Large Write shows its final added line')
    journey.keys(b'\x0f', 'Collapse Large Write')
    journey.wait(collapsed, 'Recollapsed Large Write restores the change counts and hides the final line')
