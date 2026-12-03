import base64
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
from tempfile import TemporaryDirectory
import unittest
import zipfile

from prepare_github import build_package, inspect_files, suspicious

# Streamlit AppTest restores os.environ during reruns. Preserve the original
# child-process environment, including the host's paired Git config variables.
GIT_TEST_ENV = os.environ.copy()


class GithubPreparationTests(unittest.TestCase):
    def init_repo(self, root):
        result = subprocess.run(['git', 'init', '-q'], cwd=root, capture_output=True, text=True, env=GIT_TEST_ENV)
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_staged_scan_reads_index_even_when_working_copy_has_been_sanitized(self):
        with TemporaryDirectory() as directory:
            root = Path(directory)
            shutil.copy(Path(__file__).resolve().parents[1] / 'prepare_github.py', root)
            self.init_repo(root)
            source = root / 'sample.py'
            source.write_text('AIza' + 'C' * 35)
            subprocess.run(['git', 'add', 'sample.py'], cwd=root, check=True, capture_output=True, env=GIT_TEST_ENV)
            source.write_text('sanitized working copy')
            result = subprocess.run([sys.executable, str(root / 'prepare_github.py'), '--staged'],
                                    cwd=root, capture_output=True, text=True, env=GIT_TEST_ENV)
            self.assertNotEqual(result.returncode, 0)
            self.assertIn('staged content', result.stderr)
            self.assertNotIn('C' * 35, result.stderr)

    def test_gitignore_blocks_local_secrets_but_allows_templates(self):
        with TemporaryDirectory() as directory:
            root = Path(directory)
            shutil.copy(Path(__file__).resolve().parents[1] / '.gitignore', root)
            self.init_repo(root)
            for path in ['web/.env.local', '.streamlit/secrets.toml', '.streamlit/secrets.toml.bak',
                         'data/chat.sqlite3', 'web/node_modules/package.json', 'web/.next/config.json']:
                result = subprocess.run(['git', 'check-ignore', '-q', path], cwd=root, capture_output=True, env=GIT_TEST_ENV)
                self.assertEqual(result.returncode, 0, path)
            for path in ['web/.env.example', '.streamlit/secrets.toml.example', 'web/pages/index.js']:
                result = subprocess.run(['git', 'check-ignore', '-q', path], cwd=root, capture_output=True, env=GIT_TEST_ENV)
                self.assertEqual(result.returncode, 1, path)

    def test_private_settings_never_enter_package_but_web_sql_and_lockfile_do(self):
        with TemporaryDirectory() as directory:
            root = Path(directory)
            for name in ['web/package.json', 'web/package-lock.json', 'web/.env.example',
                         'web/pages/index.js', 'web/supabase/schema.sql', 'README.md',
                         'web/.env.local', 'web/node_modules/private.js', 'web/.next/private.json',
                         '.streamlit/secrets.toml', 'data/chat.sqlite3']:
                path = root / name
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_text('private' if 'private' in name or name.endswith(('.env.local', 'secrets.toml')) else 'source', encoding='utf-8')
            with zipfile.ZipFile(build_package(root)) as archive:
                self.assertIn('web/supabase/schema.sql', archive.namelist())
                self.assertIn('web/package-lock.json', archive.namelist())
                self.assertIn('web/.env.example', archive.namelist())
                self.assertNotIn('web/.env.local', archive.namelist())
                self.assertNotIn('.streamlit/secrets.toml', archive.namelist())
                self.assertFalse(any(name.startswith(('web/node_modules/', 'web/.next/', 'data/')) for name in archive.namelist()))

    def test_secret_scan_detects_google_and_supabase_server_keys_without_printing_values(self):
        self.assertTrue(suspicious('AIza' + 'A' * 35))
        self.assertTrue(suspicious('sb_secret_' + 'a' * 24))
        payload = base64.urlsafe_b64encode(json.dumps({'role': 'service_role'}).encode()).decode().rstrip('=')
        self.assertTrue(suspicious('eyJabc.' + payload + '.signature'))
        self.assertFalse(suspicious('SUPABASE_SERVICE_ROLE_KEY=your-server-only-service-role-key'))
        with TemporaryDirectory() as directory:
            root = Path(directory)
            source = root / 'app.py'
            value = 'AIza' + 'B' * 35
            source.write_text(value)
            messages = inspect_files(root, [source])
            self.assertTrue(messages)
            self.assertNotIn(value, str(messages))
            with self.assertRaises(ValueError):
                build_package(root)
