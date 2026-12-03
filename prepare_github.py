"""Check an allow-listed source snapshot and make an uploadable ZIP; never copy local data."""
import argparse
import base64
import json
from pathlib import Path
import re
import subprocess
import zipfile

ROOT_FILES = [
    'app.py', 'check_api.py', 'package_public.py', 'prepare_github.py',
    'requirements.txt', 'requirements.lock.txt', 'README.md', 'DEPLOY.md',
    'DEPLOY_WEB.md', 'AUDIT.md', 'run.ps1', '.gitignore',
    '.streamlit/config.toml', '.streamlit/secrets.toml.example',
]
SKIP = {'node_modules', '.next', '.vercel', 'coverage', '__pycache__'}


def source_files(root: Path):
    files = [root / relative for relative in ROOT_FILES if (root / relative).is_file()]
    for folder in ('olpai', 'tests'):
        files.extend((root / folder).glob('*.py'))
    web = root / 'web'
    if web.exists():
        for path in web.rglob('*'):
            relative = path.relative_to(web)
            if any(part in SKIP for part in relative.parts) or path.is_symlink() or not path.is_file():
                continue
            if path.name.startswith('.env') and path.name != '.env.example':
                continue
            if path.suffix in {'.js', '.mjs', '.json', '.sql', '.css', '.md'} or path.name == '.env.example':
                files.append(path)
    return sorted(set(files))


def suspicious(text: str) -> bool:
    if re.search(r'AIza[0-9A-Za-z_-]{30,}', text) or re.search(r'sb_secret_[0-9A-Za-z_-]{16,}', text):
        return True
    if '-----BEGIN ' + 'PRIVATE KEY-----' in text:
        return True
    for match in re.finditer(r'eyJ[\w-]+\.([\w-]+)\.[\w-]+', text):
        try:
            payload = json.loads(base64.urlsafe_b64decode(match[1] + '=' * (-len(match[1]) % 4)))
            if payload.get('role') == 'service_role':
                return True
        except (ValueError, UnicodeError):
            pass
    return False


def inspect_files(root: Path, files):
    problems = []
    for path in files:
        relative = path.relative_to(root)
        if path.is_symlink() or path.suffix in {'.log', '.db', '.sqlite3', '.pem', '.key', '.zip'} or any(part in {'.venv', 'node_modules', 'data', 'dist', '.next', '.vercel'} for part in relative.parts):
            problems.append(f'Private/runtime path: {relative.as_posix()}')
        elif (path.name.startswith('.env') and path.name != '.env.example') or (
                '.streamlit' in relative.parts and path.name.startswith('secrets.toml') and path.name != 'secrets.toml.example'):
            problems.append(f'Local secret file: {relative.as_posix()}')
        elif path.exists() and suspicious(path.read_text(encoding='utf-8-sig', errors='replace')):
            problems.append(f'Possible credential in: {relative.as_posix()}')
    return problems


def build_package(root: Path, filename='olpai-chat-github.zip'):
    files = source_files(root)
    problems = inspect_files(root, files)
    if problems:
        raise ValueError('\n'.join(problems))
    destination = root / 'dist' / filename
    destination.parent.mkdir(exist_ok=True)
    with zipfile.ZipFile(destination, 'w', compression=zipfile.ZIP_DEFLATED) as archive:
        for path in files:
            archive.write(path, path.relative_to(root).as_posix())
    return destination


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--staged', action='store_true', help='Check exact staged contents before commit')
    args = parser.parse_args()
    root = Path(__file__).resolve().parent
    if args.staged:
        listing = subprocess.run(['git', 'diff', '--cached', '--name-only', '--diff-filter=ACMR', '-z'],
                                 cwd=root, check=True, capture_output=True).stdout
        problems = []
        for name in listing.decode('utf-8').split('\0'):
            if not name:
                continue
            path = root / name
            problems.extend(inspect_files(root, [path]))
            staged = subprocess.run(['git', 'show', f':{name}'], cwd=root, check=True,
                                    capture_output=True).stdout.decode('utf-8', errors='replace')
            if suspicious(staged):
                problems.append(f'Possible credential in staged content: {name}')
        if problems:
            raise SystemExit('\n'.join(problems))
        print('Staged files passed the credential check. Review git diff --cached before committing.')
    else:
        print(build_package(root))
        print('Includes web + SQL + guides. Excludes personal keys, databases and dependencies.')


if __name__ == '__main__':
    main()
