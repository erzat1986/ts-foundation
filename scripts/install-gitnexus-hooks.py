#!/usr/bin/env python3
"""Install GitNexus hooks without overwriting an existing custom hook."""

from pathlib import Path
import shutil
import subprocess
import sys


def git_output(*args: str) -> str:
    return subprocess.check_output(['git', *args], text=True).strip()


def install() -> None:
    root = Path(git_output('rev-parse', '--show-toplevel')).resolve()
    hooks_path = Path(git_output('rev-parse', '--git-path', 'hooks'))
    hooks = (hooks_path if hooks_path.is_absolute() else root / hooks_path).resolve()
    templates = root / '.githooks'
    hooks.mkdir(parents=True, exist_ok=True)
    pending = []
    for name in ('post-commit', 'pre-push'):
        source = templates / name
        target = hooks / name
        if not source.is_file():
            raise RuntimeError(f'Missing tracked hook template: {source}')
        if target.is_symlink() or (target.exists() and not target.is_file()):
            raise RuntimeError(f'Refusing to overwrite non-regular {name} hook: {target}')
        if target.exists():
            is_installed = bool(target.stat().st_mode & 0o111) \
                and target.read_bytes() == source.read_bytes()
            if is_installed:
                continue
            current = target.read_text(errors='replace') if target.is_file() else '<non-file hook path>'
            if current.strip():
                raise RuntimeError(f'Refusing to overwrite custom {name} hook: {target}')
        pending.append((source, target))
    for source, target in pending:
        shutil.copyfile(source, target)
        target.chmod(0o755)


if __name__ == '__main__':
    try:
        install()
    except Exception as error:
        print(str(error), file=sys.stderr)
        raise SystemExit(1)
    print('Installed GitNexus post-commit and pre-push hooks.')
