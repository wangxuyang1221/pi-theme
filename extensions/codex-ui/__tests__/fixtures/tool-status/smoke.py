"""Exercise production renderers in real InteractiveMode, including native tool state transitions."""
import codecs
import errno
import fcntl
import json
import os
from pathlib import Path
import pty
import select
import signal
import struct
import sys
import termios
import time
import pyte
from held_frame import held_frame
here = Path(__file__).resolve().parent
repo = here.parents[4]
pid, fd = pty.fork()
if pid == 0:
    os.chdir(repo)
    os.environ['TERM'] = 'xterm-256color'
    os.environ['COLORTERM'] = 'truecolor'
    os.execvp('node', ['node', str(here / 'demo.mjs'), *sys.argv[1:]])
fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack('HHHH', 60, 120, 0, 0))
screen = pyte.Screen(120, 60)
stream = pyte.Stream(screen)
decoder = codecs.getincrementaldecoder('utf-8')('replace')
status = None
output = bytearray()
screens = {}
held_frames = {}
theme = json.loads((repo / 'extensions/codex-ui/themes/codex-pi.json').read_text())
def tone(name):
    value = theme['colors'].get(name, name)
    value = theme['vars'].get(value, value)
    return value.lstrip('#').lower()
success_bash = tone('success')
success_other = tone('dim')
patch_error = tone('thinkingHigh')
target = 'all'
call_count = 4
checking_markers = False
running_colors = [tone('accent')] * call_count

def view():
    return '\n'.join((line.rstrip() for line in screen.display))

def pump():
    global status
    ready, _, _ = select.select([fd], [], [], 0.04)
    if ready:
        try:
            data = os.read(fd, 65536)
        except OSError as error:
            if error.errno != errno.EIO:
                raise
            data = b''
        output.extend(data)
        stream.feed(decoder.decode(data))
        if checking_markers:
            assert tone('dim') not in marker_colors(), f'Visible tool markers must not turn gray, including argument generation\n{view()}'
    if status is None:
        done, value = os.waitpid(pid, os.WNOHANG)
        if done:
            status = value

def wait(predicate, label, seconds=30):
    end = time.monotonic() + seconds
    while time.monotonic() < end:
        pump()
        if predicate():
            return
        if status is not None:
            break
    raise AssertionError(f'Failed: {label}\n{view()}')

def settle(seconds=0.4):
    end = time.monotonic() + seconds
    while time.monotonic() < end:
        pump()

def command(text):
    os.write(fd, text.encode() + b'\r')

def color_at_optional(text, offset=0):
    for y in range(len(screen.display) - 1, -1, -1):
        line = screen.display[y]
        if text in line:
            return screen.buffer[y][line.index(text) + offset].fg
    return None

def color_at(text, offset=0):
    found = color_at_optional(text, offset)
    if found is None:
        raise AssertionError(f'Missing text: {text}\n{view()}')
    return found

def marker_colors():
    colors = []
    prefixes = (
        '• Running ', '• Ran ', '• Failed ', '• Interrupted ', '• Timed out ', '• Exited ',
        '• Exploring', '• Explored',
        '• Writing ', '• Editing ', '• Wrote ', '• Edited ', '• Added ',
        '✘ Failed to apply patch', '✘ Write failed', '✘ Edit failed',
    )
    for y, line in enumerate(screen.display):
        stripped = line.lstrip()
        if stripped.startswith('├─ '):
            stripped = stripped[3:]
        for prefix in prefixes:
            if stripped.startswith(prefix):
                colors.append(screen.buffer[y][line.index(prefix)].fg)
                break
    return colors
try:
    wait(lambda: 'Fixture finished.' in view(), 'initial success fixtures')
    settle()
    assert 'Extension issues' not in view(), view()
    screens['success'] = view()
    colors = marker_colors()
    expected_success = [success_bash, success_other, success_other, success_other]
    assert len(colors) >= call_count, colors
    assert colors[-call_count:] == expected_success, colors
    assert color_at('Test Files') == tone('dim'), color_at('Test Files')
    assert 'export const status' not in view(), view()
    os.write(fd, b'\x0f')
    settle()
    assert color_at('export const status') == tone('toolOutput'), color_at('export const status')
    os.write(fd, b'\x0f')
    settle()
    for outcome in ['error', 'interrupted', 'timeout']:
        command(f'/demo {target} hold')
        wait(lambda: 'reading…' in view() and marker_colors()[-call_count:] == running_colors, 'held tools')
        settle()
        screens[f'running-{outcome}'] = view()
        colors = marker_colors()
        assert len(colors) >= call_count and colors[-call_count:] == running_colors, colors
        frozen, initial_animation = held_frame(screen, f'Fixture: {target} / hold')
        animations = [initial_animation]
        for _ in range(16):
            settle(0.08)
            cards, animation = held_frame(screen, f'Fixture: {target} / hold')
            assert cards == frozen, 'Held tool text, positions and cell styles must remain static'
            assert marker_colors()[-call_count:] == running_colors
            animations.append(animation)
        assert len({frame[0] for frame in animations}) >= 3, 'Working bullet shimmer must keep advancing'
        assert all(frame[2] is True for frame in animations), 'Working bullet must remain bold'
        held_frames[outcome] = {'staticRows': [row for row, _cells in frozen], 'animations': animations}
        command(f'/finish {outcome}')
        wait(lambda: 'Fixture finished.' in view().split(f'Fixture: {target} / hold')[-1], f'finish {outcome}')
        settle()
        screens[outcome] = view()
        colors = marker_colors()
        if outcome == 'error':
            expected_colors = [tone('text'), tone('error'), patch_error, patch_error]
        elif outcome == 'interrupted':
            expected_colors = [tone('warning'), tone('warning'), tone('warning'), tone('warning')]
        else:
            expected_colors = [tone('warning'), tone('error'), patch_error, patch_error]
        assert len(colors) >= call_count and colors[-call_count:] == expected_colors, (outcome, colors, expected_colors)
    for width in [80, 40, 120]:
        fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack('HHHH', 60, width, 0, 0))
        screen.resize(60, width)
        settle(0.6)
        assert 'Fixture finished.' in view(), view()
        screens[f'width-{width}'] = view()
    os.write(fd, b'\x0f')
    settle()
    screens['expanded'] = view()
    if '--play' in sys.argv:
        os.write(fd, b'\x0f')
        settle()
        command('/play')
        wait(lambda: 'Collecting fixture tests…' in view(), 'automatic playback progress', 10)
        screens['play-progress'] = view()
        wait(lambda: '(2/4 tests)' in view(), 'streaming Bash result')
        wait(lambda: 'Playback complete.' in view(), 'playback finishes')
        settle()
        assert marker_colors()[-call_count:] == expected_success
        command('/play batch')
        for tool in ['read', 'bash', 'edit', 'write']:
            label = f'Batch playback: {tool} / mixed'
            wait(lambda: label in view(), f'batch {tool} starts')
            if tool == 'read':
                wait(lambda: '• Exploring' in view(), 'native Read grouping')
                screens['batch-read-running'] = view()
            wait(lambda: label in view() and 'Playback frame finished.' in view().split(label)[-1], f'batch {tool} finishes')
            settle(0.1)
            if tool == 'bash':
                assert marker_colors()[-3:] == [success_bash, tone('text'), tone('warning')], (tool, marker_colors()[-3:], view())
            elif tool in ('edit', 'write'):
                assert marker_colors()[-3:] == [success_other, patch_error, tone('warning')], (tool, marker_colors()[-3:], view())
            else:
                assert color_at('Fixture failure') == tone('error')
                assert color_at('Operation aborted') == tone('warning')
            screens[f'batch-{tool}'] = view()
        wait(lambda: 'Playback complete.' in view(), 'batch playlist finishes')
        settle()
        command('/batch read mixed')
        wait(lambda: 'Fixture finished.' in view().split('Batch fixture: read / mixed')[-1], 'inspect static Read batch')
        os.write(fd, b'\x0f')
        wait(lambda: '• Explored' in view() and 'Fixture failure' in view(), 'expand native Read batch')
        for width in [80, 40, 120]:
            fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack('HHHH', 60, width, 0, 0))
            screen.resize(60, width)
            settle(0.6)
            assert '• Explored' in view(), view()
            assert color_at('Fixture failure') == tone('error')
            screens[f'batch-width-{width}'] = view()
        os.write(fd, b'\x0f')
        settle()
        command('/play mixed')
        wait(lambda: 'Collecting fixture tests…' in view().split('Playback: all / mixed')[-1], 'replay starts')
        command('/play stop')
        wait(lambda: 'Playback stopped.' in view(), 'stop playback')
        settle(1)
        screens['play-stopped'] = view()
    history_tool = 'read'
    before_history = len(output)
    command(f'/batch {history_tool} mixed')
    wait(
        lambda: b'Fixture finished.' in bytes(output[before_history:])
        and 'Fixture finished.' in view().split(f'Batch fixture: {history_tool} / mixed')[-1],
        'production history fixture',
    )
    settle()
    expected_err = tone('error')
    assert color_at('Fixture failure') == expected_err
    assert color_at('Operation aborted') == tone('warning')
    command('/fixture-theme light')
    wait(lambda: color_at_optional('Fixture failure') not in (None, expected_err), 'theme change repaints group colors')
    screens['light-theme'] = view()
    command('/fixture-theme codex-pi')
    wait(lambda: color_at_optional('Fixture failure') == expected_err, 'restore codex theme')
    command('/reload')
    wait(lambda: 'Reloaded' in view(), 'reload production renderers')
    settle()
    assert color_at('Fixture failure') == expected_err, view()
    assert 'Operation aborted' in view(), view()
    screens['restored-history'] = view()
    if '--restart' in sys.argv:
        command('/quit')
        wait(lambda: 'Restored fixture history.' in view(), 'restart with persisted history')
        settle()
        assert color_at('Fixture failure') == expected_err, view()
        assert 'Operation aborted' in view(), view()
        screens['restarted-history'] = view()
    command('/quit')
    wait(lambda: status is not None, 'shutdown')
    assert os.waitstatus_to_exitcode(status) == 0
    mode = '-'.join((arg.lstrip('-') for arg in sys.argv[1:])) or 'regular'
    (repo / '.tmp' / f'tool-status-smoke-{mode}.json').write_text(json.dumps({'passed': True, 'pid': pid, 'screens': screens, 'heldFrames': held_frames}, ensure_ascii=False, indent=2))
    print(json.dumps({'passed': True, 'mode': mode, 'pid': pid}))
finally:
    checking_markers = False
    (repo / '.tmp' / 'tool-status-last.ansi').write_bytes(output)
    if status is None:
        os.kill(pid, signal.SIGTERM)
        end = time.monotonic() + 5
        while status is None and time.monotonic() < end:
            pump()
        if status is None:
            os.killpg(pid, signal.SIGKILL)
            os.waitpid(pid, 0)
    os.close(fd)
