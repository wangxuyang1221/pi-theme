"""Shared fixture and native file picker for standalone and combined PTY journeys."""

BODY_MARKER = 'TINY-AUDIT-BODY-ONLY'
FILE_DRAFT = './$tiny-audit'
MANUAL_DRAFT = '$tiny-audit and $tiny-audit'


def install_collision_fixture(root):
    (root / 'workspace/$tiny-audit').write_text('ordinary file\n')
    skill = root / 'agent/skills/tiny-audit/SKILL.md'
    skill.parent.mkdir(parents=True)
    skill.write_text('---\nname: tiny-audit\ndescription: Check a tiny fixture.\n---\n\n' + BODY_MARKER + '\n')


def pick_colliding_file(journey):
    before = len(journey.requests())
    journey.keys(b'@tiny-au', 'Open native file suggestions for the colliding name')
    journey.wait(lambda: any(row.strip().startswith('→ $tiny-audit') for row in journey.rows()),
                 'Native file candidate selected', seconds=8)
    journey.keys(b'\t', 'Accept the colliding file with Tab')
    journey.wait(lambda: any(row.strip() in (FILE_DRAFT, '› ' + FILE_DRAFT, '❯ ' + FILE_DRAFT, '> ' + FILE_DRAFT)
                             for row in journey.rows()), 'Native completion inserts the guarded path', seconds=5)
    journey.check(len(journey.requests()) == before, 'Tab accepts the file without submitting a request')
