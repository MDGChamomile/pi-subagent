#!/usr/bin/env python3
"""Repository lints that replace prose rules with executable checks."""

from __future__ import annotations

import json
import re
import subprocess
from pathlib import Path

REPOSITORY = "MDGChamomile/pi-subagent"
EXTENSION = "extensions/pi-subagent"

_SELF_LINK = re.compile(
    rf"https://(?:github\.com/{REPOSITORY}/(?:blob|tree)|raw\.githubusercontent\.com/{REPOSITORY})/([^/\s>)#?]+)"
)
_PINNED_REF = re.compile(r"[0-9a-f]{40}|v\d+\.\d+\.\d+")
_PRIVATE_PATTERNS = {
    "home directory path": re.compile(r"/(?:home|Users)/[A-Za-z][\w.-]*/"),
    "private key": re.compile(r"-----BEGIN [A-Z ]*PRIVATE KEY-----"),
    "access token": re.compile(r"\b(?:sk-ant-[\w-]{20,}|sk-[A-Za-z\d]{32,}|gh[pousr]_[A-Za-z\d]{30,}|npm_[A-Za-z\d]{30,})"),
}
_BINARY_SUFFIXES = {".png", ".gif", ".jpg", ".jpeg", ".webp", ".ico"}


def worktree_files(root: Path) -> list[Path]:
    output = subprocess.run(
        ["git", "ls-files", "--cached", "--others", "--exclude-standard", "-z"],
        cwd=root, check=True, capture_output=True, text=True,
    ).stdout
    paths = (root / name for name in output.split("\0") if name)
    def regular_file(path: Path) -> bool:
        part = path
        while part != root:
            if part.is_symlink():
                return False
            part = part.parent
        return path.is_file()

    return [path for path in paths if regular_file(path)]


def unpinned_self_links(text: str) -> list[str]:
    """Links into this repository must name a commit or release, not a moving branch."""
    return [match.group(0) for match in _SELF_LINK.finditer(text) if not _PINNED_REF.fullmatch(match.group(1))]


def private_data(text: str) -> list[str]:
    return [label for label, pattern in _PRIVATE_PATTERNS.items() if pattern.search(text)]


def fenced_commands(markdown: str) -> list[tuple[int, str]]:
    commands, fenced, pending = [], False, ""
    start = 0
    for number, line in enumerate(markdown.splitlines(), 1):
        if line.lstrip().startswith("```"):
            fenced, pending = not fenced, ""
            continue
        if not fenced:
            continue
        if not pending:
            start = number
        pending += line.strip()
        if pending.endswith("\\"):
            pending = pending[:-1] + " "
            continue
        commands.append((start, pending))
        pending = ""
    return commands


def broken_commands(commands: list[tuple[int, str]], root: Path, npm_scripts: set[str]) -> list[str]:
    """Report documented npm scripts and repository scripts that do not exist."""
    failures = []
    for number, command in commands:
        script = re.match(rf"npm --prefix {EXTENSION} run (\S+)", command)
        if script and script.group(1) not in npm_scripts:
            failures.append(f"line {number}: unknown npm script")
        for path in re.findall(r"^(?:python3|node)(?:\s+-\S+)*\s+([\w./-]+\.(?:py|mjs|js|ts))\b", command):
            if not (root / path).is_file():
                failures.append(f"line {number}: missing script")
    return failures


def lint(root: Path) -> list[str]:
    npm_scripts = set(json.loads((root / EXTENSION / "package.json").read_text(encoding="utf-8"))["scripts"])
    failures = []
    for path in worktree_files(root):
        if path.suffix in _BINARY_SUFFIXES:
            continue
        relative = path.relative_to(root)
        raw = path.read_bytes()
        if path.suffix == ".md":
            try:
                text = raw.decode("utf-8")
            except UnicodeDecodeError:
                failures.append(f"{relative}: expected UTF-8 Markdown")
                continue
        else:
            text = raw.decode("utf-8", errors="replace")
        failures += [f"{relative}: possible {label}" for label in private_data(text)]
        if path.suffix == ".md":
            if unpinned_self_links(text):
                failures.append(f"{relative}: unpinned repository link")
            failures += [f"{relative}: {failure}" for failure in broken_commands(fenced_commands(text), root, npm_scripts)]
    return failures


if __name__ == "__main__":
    problems = lint(Path("."))
    if problems:
        raise SystemExit("\n".join(problems))
