"""Exercise Docker's actual exclusion rules with synthetic secret files."""
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest


class DockerContextTests(unittest.TestCase):
    def test_secrets_and_operator_files_are_excluded_at_any_depth(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            context = root / "context"
            context.mkdir()
            shutil.copy(Path(__file__).parents[2] / ".dockerignore", context / ".dockerignore")
            forbidden = [
                ".env", "src/local/.env", "src/local/.env.secret",
                "src/assets/test.pk", "src/local/test.pem", "src/local/test.key",
                "src/local/test.p12", "src/local/test.pfx",
                "docs/export.txt", "deployment/sales/export.py", "test/export.txt",
            ]
            for name in forbidden + ["src/assets/logo.png", "src/prisma/migrations/example/migration.sql"]:
                path = context / name
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_text("synthetic fixture")
            (context / "Dockerfile").write_text("FROM scratch\nCOPY . /\n")
            output = root / "result"
            subprocess.run(
                ["docker", "build", "--quiet", "--output", f"type=local,dest={output}", str(context)],
                capture_output=True, text=True, check=True,
            )
            for name in forbidden:
                self.assertFalse((output / name).exists(), name)
            self.assertTrue((output / "src/assets/logo.png").is_file())
            self.assertTrue((output / "src/prisma/migrations/example/migration.sql").is_file())
