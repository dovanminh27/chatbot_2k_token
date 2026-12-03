"""Package only allow-listed source files, never personal keys or chat data."""
from pathlib import Path

from prepare_github import build_package


def build_public_package(root: Path) -> Path:
    return build_package(root, 'olpai-chat-public.zip')


if __name__ == "__main__":
    print(build_public_package(Path(__file__).resolve().parent))
