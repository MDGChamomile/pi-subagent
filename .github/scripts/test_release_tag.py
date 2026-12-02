"""Exercise the publish workflow's release-tag gate without publishing."""
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[2]
GATE = ROOT / ".github/scripts/verify-release-tag.mjs"
WORKFLOW = ROOT / ".github/workflows/npm-publish.yml"


class ReleaseTagTests(unittest.TestCase):
    def run_gate(self, version, tag):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            manifest = root / "packaging/pi-subagent/manifest.json"
            manifest.parent.mkdir(parents=True)
            manifest.write_text(json.dumps({"version": version}))
            result = subprocess.run(
                ["node", str(GATE)], text=True, capture_output=True,
                cwd=root, env={**os.environ, "RELEASE_TAG": tag},
                timeout=10,
            )
            return result

    def test_publish_workflow_checks_ancestry_before_running_this_gate(self):
        workflow = WORKFLOW.read_text()
        gate = workflow.find("run: node .github/scripts/verify-release-tag.mjs")
        ancestry = workflow.find('git merge-base --is-ancestor "$GITHUB_SHA" origin/main')
        self.assertGreater(gate, 0)
        self.assertGreater(ancestry, 0)
        self.assertLess(ancestry, gate)

    def test_matching_stable_tag_passes(self):
        result = self.run_gate("0.4.1", "v0.4.1")
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_mismatch_fails(self):
        for tag in ("v0.4.2", "v0.4.1-rc.1", "vother"):
            with self.subTest(tag=tag):
                result = self.run_gate("0.4.1", tag)
                self.assertNotEqual(result.returncode, 0)
                self.assertIn("does not match package version v0.4.1", result.stderr)

    def test_nonstable_manifest_fails(self):
        for version in ("0.4.1-rc.1", "invalid"):
            with self.subTest(version=version):
                result = self.run_gate(version, f"v{version}")
                self.assertNotEqual(result.returncode, 0)
                self.assertIn("npm releases require a stable semver version", result.stderr)


if __name__ == "__main__":
    unittest.main()
