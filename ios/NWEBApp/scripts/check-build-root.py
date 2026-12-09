#!/usr/bin/env python3
import os
import plistlib
import subprocess
import sys

mount = '/Volumes/SSD ExtData'
root = mount + '/Digitaq-Developers/builds'
target = os.environ.get('NWEB_DD_ROOT', '')
try:
    if not target or not os.path.isabs(target) or not os.path.isdir(target):
        raise ValueError('请将 NWEB_DD_ROOT 设为已存在的团队构建子目录')
    info = plistlib.loads(subprocess.check_output(['/usr/sbin/diskutil', 'info', '-plist', mount], stderr=subprocess.DEVNULL))
    if info.get('MountPoint') != mount or info.get('VolumeUUID', '').upper() != 'C7AE8FA5-8EFE-4854-ADB1-8BD3B32845DE':
        raise ValueError('指定外置盘未挂载或卷标识不匹配')
    if os.path.realpath(root) != root or os.stat(root).st_dev != os.stat(mount).st_dev:
        raise ValueError('团队构建根不是指定外置盘上的真实目录')
    actual = os.path.realpath(target)
    if not actual.startswith(root + '/') or os.stat(actual).st_dev != os.stat(root).st_dev:
        raise ValueError('构建目录不在指定外置盘的团队根下')
    if len(sys.argv) > 1:
        name = sys.argv[1]
        if not name or name in ('.', '..') or '/' in name:
            raise ValueError('构建输出必须是单个子目录')
        output = os.path.join(actual, name)
        if os.path.islink(output):
            raise ValueError('构建输出目录不能是符号链接')
        if os.path.exists(output) and os.stat(output).st_dev != os.stat(actual).st_dev:
            raise ValueError('构建输出不在指定外置盘上')
        # Inspect the entire existing output tree before mkdir, redirection or Xcode.
        # Framework bundles legitimately link within the tree; never traverse aliases.
        device = os.stat(actual).st_dev
        pending = [output] if os.path.exists(output) else []
        while pending:
            with os.scandir(pending.pop()) as entries:
                for entry in entries:
                    if entry.is_symlink() and not os.path.realpath(entry.path).startswith(output + '/'):
                        raise ValueError('已有构建输出链接指向子目录以外')
                    if entry.stat().st_dev != device:
                        raise ValueError('已有构建输出不在指定外置盘上')
                    if entry.is_dir(follow_symlinks=False):
                        pending.append(entry.path)
    print(actual)
except (OSError, ValueError, subprocess.SubprocessError, plistlib.InvalidFileException) as exc:
    print('构建停止：' + str(exc), file=sys.stderr)
    sys.exit(1)
