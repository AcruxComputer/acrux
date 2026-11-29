"""Save and restore a cold pair of Docker volumes without starting an application."""
import argparse
from datetime import datetime, timezone
import hashlib
import json
import os
from pathlib import Path
import re
import secrets
import subprocess
import tempfile


def docker(*args):
    return subprocess.check_output(["docker", *args], text=True).strip()


def require_idle(name):
    docker("volume", "inspect", name)
    if docker("ps", "-q", "--filter", f"volume={name}"):
        raise ValueError(f"An active container mounts {name}. Stop its writers first.")


def archive_args(image, volume, mode):
    mount = f"type=volume,src={volume},dst=/data,volume-nocopy"
    if mode == "save":
        mount += ",readonly"
    args = ["docker", "run", "--rm", "--pull", "never", "--network", "none",
            "--read-only", "--mount", mount]
    if mode == "restore":
        args.append("-i")
    if mode == "save":
        return args + [image, "tar", "-C", "/data", "-cpf", "-", "."]
    return args + [image, "tar", "-C", "/data", "-xpf", "-"]


def checksum(path):
    with path.open("rb") as file:
        return hashlib.file_digest(file, "sha256").hexdigest()


def save(args):
    volumes = {"node": args.node, "postgres": args.postgres}
    if args.node == args.postgres:
        raise ValueError("Supply separate node and database volumes.")
    if args.path.exists():
        raise FileExistsError(args.path)
    for name in volumes.values():
        if not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9_.-]*", name):
            raise ValueError("Invalid volume name.")
        require_idle(name)
    image = docker("image", "inspect", "--format", "{{.Id}}", args.image)
    entries = {}
    with tempfile.TemporaryDirectory(dir=args.path.parent) as staging:
        pair = Path(staging) / "pair"
        pair.mkdir(mode=0o700)
        for role, name in volumes.items():
            path = pair / (role + ".tar")
            for source in volumes.values():
                require_idle(source)
            with path.open("xb") as out:
                subprocess.run(archive_args(image, name, "save"), stdout=out, check=True)
            entries[role] = checksum(path)
        for source in volumes.values():
            require_idle(source)
        manifest = dict(version=1, utc=datetime.now(timezone.utc).isoformat(), sha256=entries)
        (pair / "checkpoint.json").write_text(json.dumps(manifest, indent=2), encoding="utf8")
        pair.rename(args.path)


def restore(args):
    manifest = json.loads((args.path / "checkpoint.json").read_text(encoding="utf8"))
    roles = ("node", "postgres")
    if manifest.get("version") != 1 or set(manifest["sha256"]) != set(roles):
        raise ValueError("Incomplete checkpoint manifest.")
    for role in roles:
        if checksum(args.path / (role + ".tar")) != manifest["sha256"][role]:
            raise ValueError(f"Invalid {role} archive digest.")
    image = docker("image", "inspect", "--format", "{{.Id}}", args.image)
    run = secrets.token_hex(12)
    created = {}
    try:
        for role in roles:
            name = f"acruxv1-restore-{run}-{role}"
            if name in docker("volume", "ls", "--format", "{{.Name}}").splitlines():
                raise RuntimeError("Restore volume name already exists.")
            docker("volume", "create", "--label", "acrux.restore=" + run, name)
            created[role] = name
            with (args.path / (role + ".tar")).open("rb") as source:
                subprocess.run(archive_args(image, name, "restore"), stdin=source, check=True)
    except Exception:
        for name in created.values():
            label = docker("volume", "inspect", "--format", '{{index .Labels "acrux.restore"}}', name)
            if label == run:
                docker("volume", "rm", name)
        raise
    print(json.dumps(created))


if __name__ == "__main__":
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    actions = parser.add_subparsers(dest="action", required=True)
    for name in ("save", "restore"):
        action = actions.add_parser(name)
        action.add_argument("path", type=Path)
        action.add_argument("--image", default="postgres:17-alpine", help="Locally installed image containing tar")
        if name == "save":
            action.add_argument("--node", required=True)
            action.add_argument("--postgres", required=True)
    args = parser.parse_args()
    (save if args.action == "save" else restore)(args)

