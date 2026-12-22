#!/usr/bin/env python3
"""Check maintained worktree Markdown links and skill frontmatter.

This is a lightweight repository check, not a general YAML schema validator.
"""

from __future__ import annotations

import re
from pathlib import Path

from repo_lint import worktree_files


def has_required_frontmatter(text: str) -> bool:
    lines = text.splitlines()
    if not lines or lines[0] != "---":
        return False
    try:
        end = lines.index("---", 1)
    except ValueError:
        return False
    header = lines[1:end]
    for field in ("name", "description"):
        declarations = [
            (index, line.partition(":")[2].strip())
            for index, line in enumerate(header)
            if line.startswith(field + ":")
        ]
        if len(declarations) != 1:
            return False
        index, value = declarations[0]
        if value.startswith(('"', "'")):
            quoted = re.fullmatch(r'''(?:"((?:\\.|[^"\\])*)"|'((?:''|[^'])*)')(?:[ \t]+#.*)?''', value)
            if not quoted or not (quoted.group(1) or quoted.group(2) or "").strip():
                return False
        elif re.fullmatch(r"[>|](?:[1-9][+-]?|[+-][1-9]?)?(?:[ \t]+#.*)?", value):
            # A block marker alone is not a value. Only its indented content counts.
            content = []
            for line in header[index + 1:]:
                if line and not line.startswith((" ", "\t")):
                    break
                content.append(line)
            if not "".join(content).strip():
                return False
        else:
            value = re.split(r"[ \t]+#", value, maxsplit=1)[0].strip()
            if not value or value.startswith("#") or value.casefold() in {"null", "~"}:
                return False
    return True


def validate_relative_links(documents: list[Path]) -> list[str]:
    failures = []
    for document in documents:
        try:
            text = document.read_text(encoding="utf-8")
        except UnicodeDecodeError:
            failures.append(f"invalid UTF-8: {document}")
            continue
        for target in re.findall(r"\[[^]]*\]\(([^)]+)\)", text):
            destination = target.strip()
            if destination.startswith("<") and destination.endswith(">"):
                destination = destination[1:-1]
            if re.match(r"(?:[a-z][a-z\d+.-]*:|//|#)", destination, re.IGNORECASE):
                continue
            path = (document.parent / destination.split("#", 1)[0]).resolve()
            if not path.exists():
                failures.append(f"broken relative link in {document}")
    return failures


def validate_skills(skills: list[Path]) -> list[str]:
    failures = []
    for skill in skills:
        try:
            text = skill.read_text(encoding="utf-8")
        except UnicodeDecodeError:
            failures.append(f"invalid UTF-8: {skill}")
            continue
        if not has_required_frontmatter(text):
            failures.append(f"invalid frontmatter: {skill}")
    return failures + validate_relative_links(skills)


if __name__ == "__main__":
    root = Path(".")
    documents = [path for path in worktree_files(root) if path.suffix == ".md"]
    skills = [path for path in documents if path.name == "SKILL.md" and path.is_relative_to(root / "skills")]
    failures = validate_skills(skills) + validate_relative_links([path for path in documents if path not in skills])
    if failures:
        raise SystemExit("\n".join(failures))
