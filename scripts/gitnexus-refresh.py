#!/usr/bin/env python3
"""Refresh the current repository's GitNexus index and verify its HEAD marker."""

import json
from contextlib import ExitStack, contextmanager
import hashlib
import os
from pathlib import Path
import shutil
import subprocess
import sys


def git_output(*args: str, cwd: Path | None = None) -> str:
    return subprocess.check_output(['git', *args], cwd=cwd, text=True).strip()


def registry_entry(registry: Path, root: Path) -> dict:
    entries = json.loads(registry.read_text())
    for entry in entries:
        if Path(entry['path']).resolve() == root:
            return entry
    raise RuntimeError(f'GitNexus registry has no entry for {root}')


@contextmanager
def repository_refresh_lock(lock_path: Path):
    lock_path.parent.mkdir(parents=True, exist_ok=True)
    with lock_path.open('a+b') as lock_file:
        if os.name == 'nt':
            import msvcrt
            lock_file.seek(0)
            if lock_file.read(1) == b'':
                lock_file.write(b'0')
                lock_file.flush()
            lock_file.seek(0)
            msvcrt.locking(lock_file.fileno(), msvcrt.LK_LOCK, 1)
        else:
            import fcntl
            fcntl.flock(lock_file.fileno(), fcntl.LOCK_EX)
        try:
            yield
        finally:
            if os.name == 'nt':
                lock_file.seek(0)
                msvcrt.locking(lock_file.fileno(), msvcrt.LK_UNLCK, 1)
            else:
                fcntl.flock(lock_file.fileno(), fcntl.LOCK_UN)


@contextmanager
def repository_refresh_locks(lock_paths: tuple[Path, ...]):
    # 统一按规范化路径排序，避免不同home/storage组合形成反向锁顺序。
    paths = sorted({path.resolve() for path in lock_paths}, key=str)
    with ExitStack() as stack:
        for path in paths:
            stack.enter_context(repository_refresh_lock(path))
        yield


def default_alias(root: Path) -> str:
    location = str(root.resolve())
    suffix = hashlib.sha256(location.encode('utf-8')).hexdigest()[:12]
    return f'{root.name}-{suffix}'


def refresh(root: Path) -> None:
    home = Path(os.environ.get('GITNEXUS_HOME', str(Path.home() / '.gitnexus'))).expanduser()
    storage = Path(os.environ.get('GITNEXUS_STORAGE_ROOT', str(Path.home() / '.cache/gitnexus'))).expanduser()
    with repository_refresh_locks((home / '.refresh.lock', storage / '.refresh.lock')):
        refresh_locked(root, home, storage)


def refresh_locked(root: Path, home: Path, storage: Path) -> None:
    explicit_cli = os.environ.get('GITNEXUS_CLI')
    cli = explicit_cli or shutil.which('gitnexus') or str(Path.home() / '.npm-global/bin/gitnexus')
    if not Path(cli).is_file():
        raise RuntimeError('GitNexus CLI is missing; install it or set GITNEXUS_CLI')

    alias = os.environ.get('GITNEXUS_NAME', default_alias(root))
    env = dict(os.environ, GITNEXUS_HOME=str(home), GITNEXUS_STORAGE_ROOT=str(storage))
    subprocess.run([cli, 'analyze', str(root), '--name', alias, '--index-only', '--skip-fts', '--skip-agents-md'],
                   cwd=root, env=env, check=True)
    subprocess.run([cli, 'status'], cwd=root, env=env, check=True)

    head = git_output('rev-parse', 'HEAD', cwd=root)
    if registry_entry(home / 'registry.json', root).get('lastCommit') != head:
        raise RuntimeError('GitNexus registry commit does not match repository HEAD')

    mcp_home_value = os.environ.get('GITNEXUS_MCP_HOME')
    if mcp_home_value:
        mcp_home = Path(mcp_home_value).expanduser()
        if not mcp_home.is_dir():
            raise RuntimeError(f'GITNEXUS_MCP_HOME does not exist: {mcp_home}')
        mcp_alias = os.environ.get('GITNEXUS_MCP_NAME', alias)
        mcp_env = dict(env, GITNEXUS_HOME=str(mcp_home))
        subprocess.run([cli, 'analyze', str(root), '--name', mcp_alias, '--index-only', '--skip-fts', '--skip-agents-md'],
                       cwd=root, env=mcp_env, check=True)
        subprocess.run([cli, 'status'], cwd=root, env=mcp_env, check=True)
        if registry_entry(mcp_home / 'registry.json', root).get('lastCommit') != head:
            raise RuntimeError('GitNexus MCP registry commit does not match repository HEAD')


def main() -> int:
    root = Path(git_output('rev-parse', '--show-toplevel')).resolve()
    common_git_path = Path(git_output('rev-parse', '--git-common-dir', cwd=root))
    common_git = (common_git_path if common_git_path.is_absolute() else root / common_git_path).resolve()
    marker = common_git / 'graph-refresh-failed'
    try:
        refresh(root)
    except Exception as error:
        marker.write_text(f'GitNexus refresh failed: {error}\n')
        print(str(error), file=sys.stderr)
        return 1
    marker.unlink(missing_ok=True)
    print('GitNexus index is aligned with HEAD.')
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
