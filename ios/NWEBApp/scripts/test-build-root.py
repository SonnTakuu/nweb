"""Run from the external worktree with NWEB_DD_ROOT set to this card directory."""
import os
import plistlib
import shutil
import subprocess
import tempfile
from pathlib import Path

scripts = Path(__file__).resolve().parent
base = Path(subprocess.check_output(['python3', scripts / 'check-build-root.py'], text=True).strip())
with tempfile.TemporaryDirectory(dir=base) as tmp:
    box = Path(tmp)
    copies = box / 'scripts'
    copies.mkdir()
    target = box / 'card'
    target.mkdir()
    outside = box / 'untouched'
    outside.mkdir()
    fake = box / 'diskutil'
    plist = box / 'volume.plist'
    fake.write_text('#!/bin/sh\n[ "$VOLUME" != missing ] || exit 1\n/bin/cat "$PLIST"\n')
    fake.chmod(0o700)
    plist.write_bytes(plistlib.dumps(dict(MountPoint='/Volumes/SSD ExtData', VolumeUUID='WRONG')))
    original = (scripts / 'check-build-root.py').read_text()
    for entry, args, dirname in [('build-sim.sh', ['canary'], 'sim-canary'),
                                 ('build.sh', ['nweb', 'canary'], 'nweb-canary-sim')]:
        shutil.copy(scripts / entry, copies)
        # No build tool or private overlay is reachable in this isolated project.
        for case in ['unset', 'internal', 'missing', 'uuid', 'Build'] + (
                ['build.log', 'brand-channel.xcconfig'] if entry == 'build.sh' else []):
            env = dict(os.environ, NWEB_DD_ROOT=str(target), VOLUME=case, PLIST=str(plist))
            checker = original
            output = target / dirname
            if case == 'unset':
                del env['NWEB_DD_ROOT']
            elif case == 'internal':
                env['NWEB_DD_ROOT'] = str(Path.home())
            elif case in ('missing', 'uuid'):
                checker = checker.replace('/usr/sbin/diskutil', str(fake))
            else:
                output.mkdir()
                (output / case).symlink_to(outside if case == 'Build' else outside / 'file')
            (copies / 'check-build-root.py').write_text(checker)
            result = subprocess.run(['sh', copies / entry, *args], env=env, capture_output=True, text=True)
            assert result.returncode == 1 and result.stderr.startswith('构建停止：'), (case, result)
            assert not (box / 'build').exists() and not list(outside.iterdir())
            if output.exists():
                assert [p.name for p in output.iterdir()] == [case]
                (output / case).unlink()
                output.rmdir()
            assert not list(target.iterdir())
            print(entry, case, 'exit=1, no writes')
