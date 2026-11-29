import importlib.util
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch
from types import SimpleNamespace


def load(name, filename):
    spec = importlib.util.spec_from_file_location(name, Path(__file__).parent / filename)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


checkpoint = load("checkpoint", "host/checkpoint.py")
source = load("pack_source", "pack-source.py")


class ReleaseTests(unittest.TestCase):
    def test_interrupted_cold_pair_can_retry_the_same_destination(self):
        with TemporaryDirectory() as tmp:
            args = SimpleNamespace(path=Path(tmp) / "pair", node="n", postgres="p", image="local")
            with patch.object(checkpoint, "docker", return_value=""), patch.object(checkpoint, "require_idle"), \
                    patch.object(checkpoint.subprocess, "run", side_effect=[None, OSError("copy interrupted")]):
                with self.assertRaisesRegex(OSError, "copy interrupted"):
                    checkpoint.save(args)
            self.assertFalse(args.path.exists())
            with patch.object(checkpoint, "docker", return_value=""), patch.object(checkpoint, "require_idle"), \
                    patch.object(checkpoint.subprocess, "run"):
                checkpoint.save(args)
                with self.assertRaises(FileExistsError):
                    checkpoint.save(args)
            self.assertTrue((args.path / "checkpoint.json").exists())

    def test_source_package_requires_all_program_interfaces(self):
        original = Path.read_bytes
        def read(path):
            if path.name == "acrux_bridge.json" and path.parent.name == "idl":
                raise FileNotFoundError(path.name)
            return original(path)
        with TemporaryDirectory() as tmp, patch.object(Path, "read_bytes", read):
            output = Path(tmp) / "source.tar.gz"
            with self.assertRaises(FileNotFoundError):
                source.pack("0.4.38-v1", output)
            self.assertFalse(output.exists(), "An incomplete archive must not be published.")


if __name__ == "__main__":
    unittest.main()
