"""Package a staged CLI with reproducible metadata on Linux and Windows."""
import gzip
from pathlib import Path
import sys
import tarfile
import zipfile


def pack(folder):
    files = sorted(path for path in folder.rglob("*") if path.is_file())
    if folder.name.endswith("-windows-x86_64"):
        with zipfile.ZipFile(folder.parent / (folder.name + ".zip"), "w") as archive:
            for path in files:
                entry = zipfile.ZipInfo(path.relative_to(folder.parent).as_posix(), (1980, 1, 1, 0, 0, 0))
                entry.create_system = 3
                entry.external_attr = 0o100644 << 16
                entry.compress_type = zipfile.ZIP_DEFLATED
                archive.writestr(entry, path.read_bytes())
    else:
        with (folder.parent / (folder.name + ".tar.gz")).open("wb") as raw, \
                gzip.GzipFile(filename="", mode="wb", fileobj=raw, mtime=0) as gz, \
                tarfile.open(mode="w|", fileobj=gz) as archive:
            for path in files:
                entry = tarfile.TarInfo(path.relative_to(folder.parent).as_posix())
                entry.mode = 0o755 if path == folder / "acrux" else 0o644
                entry.size = path.stat().st_size
                with path.open("rb") as source:
                    archive.addfile(entry, source)


if __name__ == "__main__":
    pack(Path(sys.argv[1]).resolve())
