"""Keep publishing the release separate from authorization to deploy it."""
from pathlib import Path
import re
import unittest


class TestDeploymentGate(unittest.TestCase):
    def test_only_explicit_manual_test_dispatch_can_deploy(self):
        workflow = (Path(__file__).parents[2] / ".github/workflows/ci.yml").read_text()
        section = workflow.split("\n  deploy-test:\n", 1)[1].split("\n  deploy-production:", 1)[0]
        condition = re.search(r"^    if: (.+)$", section, re.MULTILINE).group(1)
        self.assertEqual(condition, "github.event_name == 'workflow_dispatch' && github.ref == 'refs/heads/test' && inputs.deploy_test")
        dispatch = workflow.split("  workflow_dispatch:\n", 1)[1].split("\npermissions:", 1)[0]
        self.assertRegex(dispatch, r"(?s)deploy_test:.*?type: boolean\n        default: false")
        docker = workflow.split("\n  docker:\n", 1)[1].split("\n  deploy-test:", 1)[0]
        self.assertIn("needs: quality", docker)
        self.assertIn("push: ${{ github.event_name != 'pull_request' && github.ref == 'refs/heads/test' }}", docker)
