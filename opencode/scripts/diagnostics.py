#!/usr/bin/env python3
"""本机只读诊断。"""
from contextlib import contextmanager
import errno
import hashlib
import json
import os
from pathlib import Path
import re
import stat
import sys

from safety import ACPX_PACKAGE, acpx_entry, ancestors, directory


class ReadError(ValueError):
    pass


@contextmanager
def private_fd(path, maximum):
    # 同 fd 校验；原子替换有界重开。
    for _ in range(3):
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        try:
            info = os.fstat(fd)
            if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
                raise ReadError('UNSAFE_FILE')
            if info.st_nlink == 0:
                continue
            if info.st_nlink != 1:
                raise ReadError('UNSAFE_FILE')
            if info.st_size > maximum:
                raise ReadError('READ_LIMIT')
            yield fd, info
            return
        finally:
            os.close(fd)
    raise ReadError('FILE_CHANGED')


def read_bytes(path, maximum):
    with private_fd(path, maximum) as (fd, _):
        data = bytearray()
        while len(data) <= maximum:
            chunk = os.read(fd, min(65536, maximum + 1 - len(data)))
            if not chunk:
                return bytes(data)
            data.extend(chunk)
        raise ReadError('READ_LIMIT')


def read_json(path, maximum=65536):
    try:
        return json.loads(read_bytes(path, maximum))
    except (UnicodeError, json.JSONDecodeError):
        raise ReadError('INVALID_RECORD') from None


def error_code(error):
    if isinstance(error, ReadError):
        known = {'UNSAFE_FILE', 'READ_LIMIT', 'FILE_CHANGED', 'INVALID_RECORD', 'OWNER_MISMATCH',
                 'TASK_STORE_MISSING', 'INVALID_ARGUMENTS', 'INSTALLATION_MISMATCH'}
        return str(error) if str(error) in known else 'READ_FAILED'
    if isinstance(error, FileNotFoundError):
        return 'MISSING'
    if isinstance(error, OSError):
        return 'UNSAFE_FILE' if error.errno in (errno.ELOOP, errno.ENOTDIR) else 'READ_FAILED'
    return 'INVALID_RECORD'


def task_root(root):
    if not (root / 'runtime/tasks-v3').is_dir():
        raise ReadError('TASK_STORE_MISSING')


def doctor(root, launched_version=None, quick=False):
    import install
    import profiles
    files = dict.fromkeys(sorted(install.PAYLOAD_FILES | {'settings.json', ACPX_PACKAGE}), 1024 * 1024)
    binaries = {'opencode': 352 * 1024 * 1024, 'node/bin/node': 160 * 1024 * 1024}
    files.update(binaries)
    names = ['active_launcher', 'installed_inventory', 'settings', 'private_layout',
             *(item for name in files for item in ([name + ':metadata', name] if name in binaries else [name])),
             'acpx_cli', 'runtime_pins', 'bin/opencode', 'bin/acpx', 'bin/opencode-task', 'git_trust', 'module_profile', 'task_capabilities']
    checks = {name: {'name': name, 'status': 'not_checked'} for name in names}
    actual = profile = features = None
    current = 'active_launcher'

    def step(name):
        nonlocal current
        checks[current]['status'] = 'ok'
        current = name

    def require(condition):
        if not condition:
            raise ReadError('INSTALLATION_MISMATCH')

    def verify(name, maximum):
        expected = manifest['files'][name]
        file = version / name
        for parent in list(file.parents)[:len(Path(name).parts) - 1]:
            directory(parent)
        with private_fd(file, maximum) as (fd, info):
            require(stat.S_IMODE(info.st_mode) == expected['mode'])
            if name in binaries:
                require(info.st_mode & 0o100)
                if quick:
                    # 只核对同 fd 的类型、属主、私有权限、单链接、大小上限及可执行位。
                    checks[name]['reason'] = 'quick_mode'
                    return
                step(name)
            digest, count = hashlib.sha256(), 0
            while chunk := os.read(fd, min(65536, maximum + 1 - count)):
                count += len(chunk)
                if count > maximum:
                    raise ReadError('READ_LIMIT')
                digest.update(chunk)
            require(digest.hexdigest() == expected['sha256'])

    try:
        ancestors(root)
        directory(root)
        target = os.readlink(root / 'active')
        active = re.fullmatch(install.ACTIVE_TARGET, target)
        require(active)
        directory(root / 'versions')
        version = directory(root / target)
        require(launched_version is None or version == launched_version)
        step('installed_inventory')
        manifest = read_json(version / 'installed.json', 8 * 1024 * 1024)
        step('settings')
        settings = read_json(version / 'settings.json')
        tag = active[1]
        legacy = '-ricky.' in tag
        install.validate(settings, legacy=legacy)
        require(settings['release_tag'] == tag)
        step('private_layout')
        require(settings['install_root'] == str(root) and read_json(root / 'owner.json') == {
            'schema': 1, 'uid': os.getuid(), 'workspace_id': settings['workspace_id']})
        for name in ('bin', 'runtime', *('runtime/' + n for n in ('home', 'config', 'data', 'cache', 'state', 'tmp'))):
            directory(root / name)
        for name, maximum in files.items():
            step(name + ':metadata' if name in binaries else name)
            verify(name, maximum)
        step('acpx_cli')
        acpx = read_json(version / ACPX_PACKAGE)
        verify(str(acpx_entry(acpx)), 1024 * 1024)
        step('runtime_pins')
        identity = manifest['identity']
        pin = read_json(version / 'package.json')['dependencies']['acpx']
        require(all(identity[k] == settings[k] for k in ('release_tag', 'release_asset', 'release_sha256')))
        require(identity['node'] == install.NODE_VERSION and identity['acpx'] == acpx['version'] == pin
                and pin in ('0.21.1', install.ACPX_VERSION))
        if legacy:
            verify('metadata.json', 1024 * 1024)
            meta = read_json(version / 'metadata.json')
            require(meta['source_tag'] == tag and meta['version'] == tag[1:]
                    and meta['binary_sha256'] == manifest['files']['opencode']['sha256'])
        actual = {'opencode': tag, 'node': install.NODE_VERSION, 'acpx': pin,
                  'evidence': 'installed_inventory_and_metadata' if legacy else 'installed_inventory', 'executed': False}
        for tool in ('opencode', 'acpx', 'opencode-task'):
            step('bin/' + tool)
            with private_fd(root / 'bin' / tool, 8192) as (fd, info):
                require(os.read(fd, 8193).decode() == install.wrapper(root, tool) and info.st_mode & 0o100)
        step('git_trust')
        directory(root / 'runtime/git')
        step('module_profile')
        profile = profiles.information(settings.get('runtime_profile', 'none'),
                                       bool(os.environ.get('OPENCODE_MODULE_CONFIG')), os.environ, version)
        step('task_capabilities')
        status = read_json(root / 'status.json')
        require(status['state'] == 'ready' and status['features']['task_callbacks'] == 1)
        require(status['active'] == os.readlink(root / 'active') == target and status['versions'] == {
            key: actual[key] for key in ('opencode', 'node', 'acpx')})
        features = {'task_callbacks': 1, 'readonly_commands': ['list', 'doctor', 'status', 'result']}
        checks[current]['status'] = 'ok'
    except (OSError, ValueError, KeyError, TypeError) as error:
        checks[current].update(status='failed', code=error_code(error))
    return {'version': 1, 'read_only': True, 'mode': 'quick' if quick else 'full',
            'ok': checks['task_capabilities']['status'] == 'ok',
            'checks': list(checks.values()), 'runtime': actual, 'features': features, 'profile': profile,
            'launcher': 'bin/opencode-task -> active/runtime.py',
            'not_checked': ['provider_health', 'mcp_health', 'external_config_contents', 'agent_execution',
                             'task_history', 'full_dependency_inventory', 'runtime_version_execution',
                             *([name + ':content_and_sha256' for name in binaries] if quick else [])],
            'guidance': ('快速静态核对；未读二进制内容或核验其哈希，不证明完整性或服务健康。' if quick else
                         '完整安装校验；不证明服务健康。') + '遇错即停；后续未检。'}


def main():
    try:
        if sys.argv[1:2] == ['--root'] and len(sys.argv) in (3, 4) and sys.argv[3:] in ([], ['--quick']):
            value = doctor(Path(sys.argv[2]), quick=sys.argv[3:] == ['--quick'])
        else:
            raise ReadError('INVALID_ARGUMENTS')
        print(json.dumps(value, ensure_ascii=False))
        return 0 if value.get('ok', True) else 1
    except (OSError, ValueError, KeyError, TypeError, ImportError) as error:
        print(json.dumps({'error': {'code': error_code(error), 'hint': '核对命令及私有安装记录；不要修改历史记录来消除诊断。'}}))
        return 1


if __name__ == '__main__':
    sys.exit(main())
