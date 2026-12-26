"""Check the pinned Pi host and the built package before a terminal journey."""
import argparse
import json
import subprocess
from pathlib import Path

import pyte


def inspect(repo, package):
    manifest = json.loads((package / 'package.json').read_text())
    resources = manifest['pi']
    registry = {entry['name']: entry['theme'] for entry in json.loads((repo / 'config/plugins.json').read_text())}
    if package.name not in registry:
        raise ValueError(f'Unregistered plugin {package.name}; register it in config/plugins.json')
    theme = registry[package.name]
    expected = {'extensions': ['./dist/index.js']}
    if theme is not None:
        expected['themes'] = [f'./themes/{theme}.json']
    elif resources.get('themes'):
        raise ValueError(f'Theme-less plugin {package.name} should not declare themes: {resources["themes"]}')
    for kind, entries in expected.items():
        if set(resources.get(kind, [])) != set(entries) or len(resources.get(kind, [])) != len(entries):
            raise ValueError(f'Unexpected {kind} in {package}: {resources.get(kind)}')
        for entry in entries:
            if not (package / entry).is_file():
                raise FileNotFoundError(package / entry)
    host = subprocess.run(
        ['node', '--input-type=module', '-e',
         'import {inspectPiHost} from "./scripts/pi-host.mjs"; console.log(JSON.stringify(inspectPiHost()))'],
        cwd=repo, capture_output=True, text=True, check=True, timeout=10,
    )
    return {'package': str(package), 'resources': resources, 'host': json.loads(host.stdout),
            'pyte': pyte.__file__}


def doctor(repo, package, evidence, label):
    name = f'doctor-{label}.json'
    (evidence / name).write_text(json.dumps(inspect(repo, package), indent=2))
    return name


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('package', type=Path)
    args = parser.parse_args()
    print(json.dumps(inspect(Path.cwd(), args.package.resolve()), indent=2))
