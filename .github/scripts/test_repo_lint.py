from __future__ import annotations

import json
import re
import subprocess
import tempfile
import unittest
from pathlib import Path

from repo_lint import broken_commands, fenced_commands, lint, private_data, unpinned_self_links, worktree_files

ROOT = Path(__file__).resolve().parents[2]


class RepositoryLintTests(unittest.TestCase):
    def test_checks_worktree_additions_without_opening_deleted_ignored_or_linked_files(self):
        with tempfile.TemporaryDirectory() as temp:
            repo = Path(temp)
            subprocess.run(["git", "init", "-q", temp], check=True)
            (repo / "before.md").touch()
            (repo / "dir").mkdir()
            (repo / "dir/tracked.md").touch()
            subprocess.run(["git", "add", "before.md", "dir"], cwd=repo, check=True)
            (repo / "dir").rename(repo / "ignored")
            (repo / "dir").symlink_to(repo / "ignored", target_is_directory=True)
            (repo / "before.md").rename(repo / "after.md")
            (repo / ".gitignore").write_text("ignored.md\nignored/\n", encoding="utf-8")
            (repo / "ignored.md").touch()
            (repo / "link.md").symlink_to(repo / "ignored.md")
            self.assertEqual(set(worktree_files(repo)), {repo / "after.md", repo / ".gitignore"})

    def test_self_links_must_pin_a_commit_or_release(self):
        sha = "3cf3ece9dcedd7c686d42c37ca91eabd7b9ecb9f"
        self.assertEqual(unpinned_self_links(
            f"https://github.com/MDGChamomile/pi-subagent/blob/{sha}/a.md "
            "https://raw.githubusercontent.com/MDGChamomile/pi-subagent/v1.2.3/a.png "
            "https://github.com/MDGChamomile/other/blob/main/a.md"
        ), [])
        self.assertEqual(unpinned_self_links("[release](https://github.com/MDGChamomile/pi-subagent/tree/v1.2.3)"), [])
        self.assertTrue(unpinned_self_links("[branch](https://github.com/MDGChamomile/pi-subagent/tree/updates)"))
        self.assertEqual(unpinned_self_links("<https://github.com/MDGChamomile/pi-subagent/tree/v1.2.3>"), [])
        self.assertTrue(unpinned_self_links("<https://github.com/MDGChamomile/pi-subagent/tree/main>"))
        for ref in ("main", "updates", "3cf3ece", "v1.2"):
            with self.subTest(ref=ref):
                self.assertEqual(len(unpinned_self_links(
                    f"https://github.com/MDGChamomile/pi-subagent/tree/{ref}/docs"
                )), 1)

    def test_detects_private_data(self):
        self.assertEqual(private_data("/tmp/x and ~/.pi/agent and /home/ and $HOME/work"), [])
        self.assertEqual(private_data("see /home" + "/alice/src/x"), ["home directory path"])
        self.assertEqual(private_data("/Users" + "/bob/.pi"), ["home directory path"])
        self.assertEqual(private_data("-----BEGIN OPENSSH " + "PRIVATE KEY-----"), ["private key"])
        self.assertEqual(private_data("token ghp_" + "a" * 36), ["access token"])

    def test_documented_commands_must_exist(self):
        commands = fenced_commands(
            "text `npm --prefix extensions/pi-subagent run nope`\n"
            "```bash\n"
            "npm --prefix extensions/pi-subagent run check\n"
            "npm --prefix extensions/pi-subagent run missing\n"
            "python3 -B .github/scripts/repo_lint.py \\\n  --flag\n"
            "python3 -B scripts/absent.py --private synthetic-secret-marker\n"
            "```\n"
        )
        self.assertEqual(len(commands), 4)
        self.assertEqual(broken_commands(commands, ROOT, {"check"}), [
            "line 4: unknown npm script",
            "line 7: missing script",
        ])

    def test_binary_artifact_does_not_hide_markdown_findings(self):
        with tempfile.TemporaryDirectory() as temp:
            repo = Path(temp)
            subprocess.run(["git", "init", "-q", temp], check=True)
            package = repo / "extensions/pi-subagent/package.json"
            package.parent.mkdir(parents=True)
            package.write_text('{"scripts": {}}', encoding="utf-8")
            (repo / "package.tgz").write_bytes(b"\x1f\x8b\xff")
            (repo / "README.md").write_text("```bash\nnode missing.js private-marker\n```", encoding="utf-8")
            (repo / "legacy.txt").write_bytes(b"\x93" + b"-----BEGIN " + b"PRIVATE KEY-----")
            self.assertEqual(sorted(lint(repo)), ["README.md: line 2: missing script", "legacy.txt: possible private key"])

    def test_retargeting_rechecks_the_same_task_head(self):
        workflow = (ROOT / ".github/workflows/validation.yml").read_text(encoding="utf-8")
        events = re.search(r"^  pull_request:\n    types: \[([^\]]+)\]", workflow, re.M)
        self.assertIsNotNone(events)
        self.assertTrue({"opened", "reopened", "synchronize", "edited"} <= set(events[1].split(", ")))
        job = workflow.split("  pr-base:\n", 1)[1].split("\n  skills:", 1)[0]
        shell = job.split("        run: |\n", 1)[1]
        for base, expected in (("main", 1), ("updates", 0)):
            result = subprocess.run(["bash", "-c", shell], capture_output=True,
                                    env={"BASE": base, "HEAD": "task/fixed", "SAME_REPOSITORY": "true"})
            self.assertEqual(result.returncode, expected)

    def test_check_script_runs_every_validation_workflow_check(self):
        scripts = json.loads((ROOT / "extensions/pi-subagent/package.json").read_text(encoding="utf-8"))["scripts"]
        workflow = (ROOT / ".github/workflows/validation.yml").read_text(encoding="utf-8")
        checks = re.findall(r"^\s+- run: ((?:npm run \S+|npm test|python3 .+))$", workflow, re.MULTILINE)
        self.assertGreaterEqual(len(checks), 5)
        for check in checks:
            with self.subTest(check=check):
                self.assertIn(check.replace(" -v", ""), scripts["check"])

    def test_publish_workflow_pins_actions_to_commits(self):
        workflow = (ROOT / ".github/workflows/npm-publish.yml").read_text(encoding="utf-8")
        actions = re.findall(r"uses: (\S+)(.*)$", workflow, re.MULTILINE)
        self.assertTrue(actions)
        for action, comment in actions:
            with self.subTest(action=action):
                self.assertRegex(action, r"@[0-9a-f]{40}$")
                self.assertRegex(comment, r"# v\d+")

    def test_repository_passes(self):
        self.assertEqual(lint(ROOT), [])


if __name__ == "__main__":
    unittest.main()
