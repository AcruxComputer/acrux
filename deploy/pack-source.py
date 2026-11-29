"""Build the source archive plus the exact Docker and npm build inputs."""
import argparse
import base64
import gzip
import hashlib
import io
import json
import os
from pathlib import Path
import re
import tarfile
import tempfile

root = Path(__file__).resolve().parents[1]


def source_inputs():
    inputs = set()
    excluded = {"node_modules", "target", "dist", "keys", "reports", ".git", ".ledger", ".anchor", "__pycache__", ".work", ".v1-work"}
    for folder in ("api", "chain", "contract", "deploy", "fixtures", "node", "sdk", "spec"):
        for base, dirs, names in os.walk(root / folder):
            dirs[:] = [n for n in dirs if n not in excluded and not (Path(base) / n).is_symlink()]
            for name in names:
                path = Path(base) / name
                if (path.is_symlink() or ("env" in name.split(".") and not name.endswith(".example"))
                        or (path.parent == root / "node" and name.startswith("audit-") and path.suffix == ".sh")
                        or name.endswith((".redb", ".log", ".tsbuildinfo", ".pem", ".key", ".pyc"))
                        or "keypair" in name.lower()):
                    continue
                inputs.add(path)
    inputs.update(root / name for name in ("README.md", ".dockerignore", ".gitignore"))
    for pkg in ("api", "chain", "sdk", "fixtures"):
        lock = json.loads((root / pkg / "package-lock.json").read_bytes())
        for row in lock["packages"].values():
            target = row.get("resolved", "")
            if not target.startswith("file:"):
                continue
            path = (root / pkg / target[5:]).resolve()
            if path.parent != root / "dist-pack" or path.suffix != ".tgz":
                raise ValueError(f"Unexpected local package in {pkg}")
            digest = base64.b64encode(hashlib.sha512(path.read_bytes()).digest()).decode()
            if row.get("integrity") != "sha512-" + digest:
                raise ValueError(f"Lock integrity mismatch for {path.name}")
            inputs.add(path)
    public_genesis = (root / "chain/genesis/acrux-net.json").read_bytes().replace(b"\r\n", b"\n")
    if hashlib.sha256(public_genesis).hexdigest() != "4db051c108e1fe6ef7faa616443784ccadea6673122fbb2d38befc0ebaf36a41":
        raise ValueError("Release packages require the public development genesis.")
    for name in ("demo_pool", "hub_registry", "acrux_bridge"):
        inputs.add(root / "chain/target/idl" / (name + ".json"))
        inputs.add(root / "chain/target/deploy" / (name + ".so"))
    return sorted(inputs)


def pack(version, output):
    if not re.fullmatch(r"[0-9]+\.[0-9]+\.[0-9]+(?:-[A-Za-z0-9.-]+)?", version):
        raise ValueError("Invalid release version.")
    files = source_inputs()
    prefix = f"acrux-{version}-src/"
    with tempfile.TemporaryDirectory(dir=output.parent) as staging:
        archive = Path(staging) / "source.tar.gz"
        write_archive(files, prefix, archive)
        os.link(archive, output)


def write_archive(files, prefix, archive):
    with archive.open("xb") as raw, gzip.GzipFile(filename="",mode="wb",fileobj=raw,mtime=0) as gz, tarfile.open(mode="w|",fileobj=gz) as tar:
        hashes = {}
        def emit(name, content, mode):
            info = tarfile.TarInfo(prefix + name)
            info.size, info.mode = len(content), mode
            tar.addfile(info, io.BytesIO(content))
        for path in files:
            data = path.read_bytes()
            name = path.relative_to(root).as_posix()
            hashes[name] = hashlib.sha256(data).hexdigest()
            emit(name, data, 0o755 if path.suffix == ".sh" else 0o644)
        emit("SOURCE-INPUTS.json", (json.dumps(hashes,indent=2)+"\n").encode(), 0o644)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("version")
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    pack(args.version, args.output)

