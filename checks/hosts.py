"""Compile the two actual loaders in an isolated fixture against local source trees."""
import argparse
from pathlib import Path
import subprocess
import tempfile


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('akasha', type=Path)
    parser.add_argument('os', type=Path)
    checks = Path(__file__).resolve().parent
    parser.add_argument('--packages', type=Path, default=checks.parent / 'integrations')
    args = parser.parse_args()
    akasha, os = args.akasha.resolve().as_posix(), args.os.resolve().as_posix()
    if any(c in path for c in ('"', '\n', '\r') for path in (akasha, os)):
        parser.error('Invalid checkout path')
    with tempfile.TemporaryDirectory() as work:
        root = Path(work)
        (root / 'src').mkdir()
        for src, dest in [('host-dependencies.toml', 'Cargo.toml'), ('hosts.rs', 'src/main.rs')]:
            source = (checks / src).read_text(encoding='utf-8')
            (root / dest).write_text(source.replace('@OS@', os).replace('@AKASHA@', akasha), encoding='utf-8')
        subprocess.run(['cargo', 'run', '--', str(args.packages.resolve())], cwd=root, check=True)


if __name__ == '__main__':
    main()
