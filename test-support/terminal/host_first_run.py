"""Seed Pi's first-run settings in isolated terminal journeys."""
import json
import os
from pathlib import Path


SEED = json.loads((Path(__file__).resolve().parents[1] / 'fixtures/host-first-run-settings.json').read_text(encoding='utf-8'))


def resolve_agent_dir(args, env, cwd):
    """Resolve Pi's last --agent-dir override, falling back to the journey's profile."""
    agent_dir = None
    tokens = iter(args)
    for token in tokens:
        if token == '--':
            break
        if token == '--agent-dir':
            agent_dir = next(tokens, None)
            if not agent_dir:
                raise ValueError('--agent-dir requires a directory')

    raw = agent_dir if agent_dir is not None else env['PI_CODING_AGENT_DIR']
    if raw == '~' or raw.startswith('~/'):
        raw = (env.get('HOME') or os.path.expanduser('~')) + raw[1:]
    return Path(os.path.abspath(Path(cwd) / raw))


def ensure_seed(agent_dir):
    """Fill missing first-run keys and return them, or return None for invalid settings."""
    path = agent_dir / 'settings.json'
    try:
        current = json.loads(path.read_text(encoding='utf-8-sig'))
    except FileNotFoundError:
        current = {}
    except (OSError, ValueError):
        return None
    if not isinstance(current, dict):
        return None

    missing = {key: value for key, value in SEED.items() if key not in current}
    if missing:
        agent_dir.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps({**current, **missing}), encoding='utf-8')
    return sorted(missing)
