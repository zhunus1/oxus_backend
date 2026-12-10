"""Render actual Compose with synthetic webhook secrets, without starting services."""
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[2]


class SalesIntegrationConfigTests(unittest.TestCase):
    def test_wazzup_callback_credentials_reach_backend_and_migrator(self):
        expected = {
            "WAZZUP_WEBHOOK_CRM_KEY": "synthetic-task08-crm-key",
            "WAZZUP_WEBHOOK_URL_TOKEN": "synthetic-task08-url-token-32-characters",
        }
        with tempfile.TemporaryDirectory() as directory:
            env_file = Path(directory) / "synthetic.env"
            env_file.write_text((ROOT / "deployment/.env.example").read_text())
            env = {**os.environ, **expected}
            result = subprocess.run(
                ["docker", "compose", "--env-file", str(env_file), "-f",
                 str(ROOT / "deployment/compose.yaml"), "config", "--format", "json"],
                env=env, capture_output=True, text=True, check=True,
            )
            services = json.loads(result.stdout)["services"]
            for service in ["backend", "migrator"]:
                for key, value in expected.items():
                    self.assertEqual(services[service]["environment"].get(key), value,
                                     f"{service} does not receive {key}")
