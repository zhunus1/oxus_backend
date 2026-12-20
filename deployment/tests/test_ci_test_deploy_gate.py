"""Check which CI runs can deploy an image to Test."""
from pathlib import Path
import re
import unittest


class TestDeploymentGate(unittest.TestCase):
    def test_test_push_or_explicit_test_dispatch_can_deploy_after_build(self):
        workflow = (Path(__file__).parents[2] / ".github/workflows/ci.yml").read_text()
        section = workflow.split("\n  deploy-test:\n", 1)[1].split("\n  deploy-production:", 1)[0]
        condition = re.search(r"^    if: (.+)$", section, re.MULTILINE).group(1)
        self.assertEqual(
            condition,
            "github.ref == 'refs/heads/test' && (github.event_name == 'push' || "
            "(github.event_name == 'workflow_dispatch' && inputs.deploy_test))",
        )
        self.assertIn("\n    needs: docker\n", section)
        self.assertIn("DEPLOY_IMAGE: ${{ needs.docker.outputs.image }}", section)
        dispatch = workflow.split("  workflow_dispatch:\n", 1)[1].split("\npermissions:", 1)[0]
        self.assertRegex(dispatch, r"(?s)deploy_test:.*?type: boolean\n        default: false")
        docker = workflow.split("\n  docker:\n", 1)[1].split("\n  deploy-test:", 1)[0]
        self.assertIn("needs: quality", docker)
        self.assertIn("push: ${{ github.event_name != 'pull_request' && github.ref == 'refs/heads/test' }}", docker)
