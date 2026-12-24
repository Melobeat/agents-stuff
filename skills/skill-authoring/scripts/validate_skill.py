#!/usr/bin/env python3
"""Validate an Agent Skills directory against the portable specification.

Checks the required frontmatter, naming rules, length limits, optional field
types, body size, and relative paths referenced from SKILL.md.

Exit codes:
  0  no errors (warnings are allowed unless --strict is used)
  1  validation errors, or warnings with --strict
  2  usage error
"""

from __future__ import annotations

import argparse
import json
import re
import sys
from pathlib import Path

NAME_RE = re.compile(r"^[a-z0-9]+(?:-[a-z0-9]+)*$")
FM_KEY_RE = re.compile(r"^([A-Za-z0-9_-]+):(?:[ \t]*(.*))?$")
LINK_RE = re.compile(r"\[[^\]]*\]\(([^)]+)\)")
PATH_RE = re.compile(r"`((?:references|scripts|assets)/[^`\n]+)`")

ALLOWED_KEYS = {
    "name",
    "description",
    "license",
    "compatibility",
    "metadata",
    "allowed-tools",
    "disable-model-invocation",
}

MAX_NAME = 64
MAX_DESCRIPTION = 1024
MAX_COMPATIBILITY = 500
SOFT_BODY_LINES = 500
SOFT_BODY_TOKENS = 5000


def parse_scalar(raw: str):
    """Parse a small, common subset of YAML scalars."""
    value = raw.strip()
    if not value:
        return ""
    if value.startswith('"') and value.endswith('"'):
        try:
            return json.loads(value)
        except json.JSONDecodeError:
            return value[1:-1]
    if value.startswith("'") and value.endswith("'"):
        return value[1:-1].replace("''", "'")
    if value in {"true", "True", "TRUE"}:
        return True
    if value in {"false", "False", "FALSE"}:
        return False
    if value in {"null", "Null", "NULL", "~"}:
        return None
    if value == "{}":
        return {}
    if value == "[]":
        return []
    return value


def fold_block(lines: list[str]) -> str:
    """Join a YAML folded block scalar into a single string."""
    parts: list[str] = []
    previous_blank = True
    for line in lines:
        if line.strip() == "":
            parts.append("\n")
            previous_blank = True
        else:
            if parts and not previous_blank:
                parts.append(" ")
            parts.append(line.strip())
            previous_blank = False
    return "".join(parts).strip()


def parse_frontmatter(text: str):
    """Return (data, body, errors). Only top-level keys are parsed."""
    text = text.lstrip("\ufeff")
    lines = text.splitlines()
    if not lines or lines[0].strip() != "---":
        return {}, text, ["SKILL.md must start with YAML frontmatter delimited by ---"]

    closing = None
    for index in range(1, len(lines)):
        if lines[index].strip() == "---":
            closing = index
            break
    if closing is None:
        return {}, text, ["frontmatter is missing its closing ---"]

    raw = lines[1:closing]
    body = "\n".join(lines[closing + 1 :])
    data: dict = {}
    errors: list[str] = []
    index = 0

    while index < len(raw):
        line = raw[index]
        if not line.strip() or line.lstrip().startswith("#"):
            index += 1
            continue

        if line[0].isspace():
            errors.append(f"unexpected indented line in frontmatter: {line!r}")
            index += 1
            continue

        match = FM_KEY_RE.match(line)
        if not match:
            errors.append(f"cannot parse frontmatter line: {line!r}")
            index += 1
            continue

        key = match.group(1)
        rest = (match.group(2) or "").strip()

        if rest in {"|", "|-", "|+", ">", ">-", ">+"}:
            block_lines: list[str] = []
            cursor = index + 1
            while cursor < len(raw):
                candidate = raw[cursor]
                if candidate.strip() == "":
                    block_lines.append("")
                    cursor += 1
                    continue
                if not candidate[0].isspace():
                    break
                block_lines.append(candidate)
                cursor += 1

            non_empty = [line for line in block_lines if line.strip()]
            if non_empty:
                indent = min(len(line) - len(line.lstrip(" ")) for line in non_empty)
                block_lines = [
                    line[indent:] if len(line) >= indent else "" for line in block_lines
                ]

            if rest.startswith(">"):
                data[key] = fold_block(block_lines)
            else:
                data[key] = "\n".join(block_lines).strip()
            index = cursor
            continue

        if rest == "":
            nested: list[str] = []
            cursor = index + 1
            while cursor < len(raw) and (
                raw[cursor].strip() == "" or raw[cursor][0].isspace()
            ):
                nested.append(raw[cursor])
                cursor += 1
            if any(line.strip() for line in nested):
                data[key] = {"__nested__": True}
            else:
                data[key] = ""
            index = cursor
            continue

        data[key] = parse_scalar(rest)
        index += 1

    return data, body, errors


def clean_link_target(raw: str) -> str:
    target = raw.strip()
    if target.startswith("<") and ">" in target:
        target = target[1 : target.index(">")]
    else:
        target = target.split()[0] if target.split() else target
    return target.strip("'\"")


def collect_references(body: str) -> list[str]:
    targets: list[str] = []
    for match in LINK_RE.finditer(body):
        target = clean_link_target(match.group(1))
        if target:
            targets.append(target)
    for match in PATH_RE.finditer(body):
        target = match.group(1).strip().rstrip(".,;:!?")
        if target:
            targets.append(target)
    return targets


def is_external(target: str) -> bool:
    lowered = target.lower()
    if lowered.startswith(("#", "/", "~")):
        return True
    if any(lowered.startswith(prefix) for prefix in ("http://", "https://", "mailto:", "data:")):
        return True
    return False


def validate(skill_dir: Path, strict: bool = False) -> dict:
    skill_dir = skill_dir.expanduser().resolve()
    errors: list[str] = []
    warnings: list[str] = []
    info: dict = {}

    result = {
        "skill": str(skill_dir),
        "ok": False,
        "errors": errors,
        "warnings": warnings,
        "info": info,
    }

    if not skill_dir.exists():
        errors.append(f"skill directory does not exist: {skill_dir}")
        return result
    if not skill_dir.is_dir():
        errors.append(f"skill path is not a directory: {skill_dir}")
        return result

    skill_file = skill_dir / "SKILL.md"
    if not skill_file.exists():
        errors.append("SKILL.md is missing")
        return result
    if not skill_file.is_file():
        errors.append("SKILL.md is not a regular file")
        return result

    try:
        text = skill_file.read_text(encoding="utf-8")
    except UnicodeDecodeError as exc:
        errors.append(f"SKILL.md is not valid UTF-8: {exc}")
        return result
    except OSError as exc:
        errors.append(f"cannot read SKILL.md: {exc}")
        return result

    data, body, parse_errors = parse_frontmatter(text)
    errors.extend(parse_errors)

    if not parse_errors:
        for key in data:
            if key not in ALLOWED_KEYS:
                warnings.append(f"unknown frontmatter field: {key}")

        name = data.get("name")
        if name is None:
            errors.append("frontmatter is missing required field: name")
        elif not isinstance(name, str):
            errors.append("name must be a string")
        else:
            if len(name) > MAX_NAME:
                errors.append(f"name is {len(name)} characters; maximum is {MAX_NAME}")
            if not NAME_RE.match(name):
                errors.append(
                    "name must use lowercase letters, digits, and single hyphens, "
                    "with no leading, trailing, or consecutive hyphens"
                )
            if name != skill_dir.name:
                errors.append(
                    f"name does not match the directory name: {name!r} != {skill_dir.name!r}"
                )

        description = data.get("description")
        if description is None:
            errors.append("frontmatter is missing required field: description")
        elif not isinstance(description, str):
            errors.append("description must be a string")
        elif not description.strip():
            errors.append("description must not be empty")
        elif len(description) > MAX_DESCRIPTION:
            errors.append(
                f"description is {len(description)} characters; maximum is {MAX_DESCRIPTION}"
            )

        license_value = data.get("license")
        if license_value is not None:
            if not isinstance(license_value, str):
                errors.append("license must be a string")
            elif not license_value.strip():
                warnings.append("license is present but empty")

        compatibility = data.get("compatibility")
        if compatibility is not None:
            if not isinstance(compatibility, str):
                errors.append("compatibility must be a string")
            elif not compatibility.strip():
                errors.append("compatibility must not be empty")
            elif len(compatibility) > MAX_COMPATIBILITY:
                errors.append(
                    f"compatibility is {len(compatibility)} characters; "
                    f"maximum is {MAX_COMPATIBILITY}"
                )

        metadata = data.get("metadata")
        if metadata is not None and not isinstance(metadata, dict):
            warnings.append("metadata should be a mapping of string keys to string values")

        allowed_tools = data.get("allowed-tools")
        if allowed_tools is not None and not isinstance(allowed_tools, str):
            warnings.append("allowed-tools should be a space-separated string")

        disabled = data.get("disable-model-invocation")
        if disabled is not None and not isinstance(disabled, bool):
            warnings.append("disable-model-invocation should be true or false")

    stripped_body = body.strip()
    body_lines = len(body.splitlines())
    body_chars = len(body)
    estimated_tokens = body_chars // 4
    info.update(
        {
            "body_lines": body_lines,
            "body_characters": body_chars,
            "estimated_body_tokens": estimated_tokens,
        }
    )

    if not stripped_body:
        warnings.append("SKILL.md has no body instructions after the frontmatter")
    else:
        if body_lines > SOFT_BODY_LINES:
            warnings.append(
                f"body is {body_lines} lines; the recommended maximum is {SOFT_BODY_LINES}. "
                "Move detail into references/."
            )
        if estimated_tokens > SOFT_BODY_TOKENS:
            warnings.append(
                f"body is roughly {estimated_tokens} tokens; the recommended maximum is "
                f"{SOFT_BODY_TOKENS}. Move detail into references/."
            )

    references = collect_references(body)
    info["referenced_paths"] = len(references)
    seen: set[str] = set()
    for target in references:
        if target in seen:
            continue
        seen.add(target)
        if is_external(target):
            continue
        if any(char in target for char in "*<>{}"):
            continue
        target_path = target.split("#", 1)[0]
        if not target_path:
            continue
        candidate = (skill_dir / target_path).resolve()
        if not candidate.exists():
            warnings.append(f"referenced path not found: {target}")
            continue
        try:
            candidate.relative_to(skill_dir.resolve())
        except ValueError:
            warnings.append(f"referenced path is outside the skill directory: {target}")
        if len(Path(target_path).parts) > 2:
            warnings.append(f"reference is more than one level deep: {target}")

    info["markdown_files"] = len(list(skill_dir.rglob("*.md")))
    info["scripts"] = len([p for p in (skill_dir / "scripts").glob("*") if p.is_file()]) if (skill_dir / "scripts").is_dir() else 0

    result["ok"] = not errors and (not strict or not warnings)
    return result


def print_human(result: dict) -> None:
    errors = result["errors"]
    warnings = result["warnings"]
    info = result["info"]

    print(f"Skill: {result['skill']}")
    if result["ok"]:
        print("Status: OK")
    else:
        print("Status: FAILED")

    if info:
        details = []
        if "body_lines" in info:
            details.append(f"{info['body_lines']} body lines")
        if "estimated_body_tokens" in info:
            details.append(f"~{info['estimated_body_tokens']} tokens")
        if info.get("referenced_paths"):
            details.append(f"{info['referenced_paths']} referenced paths")
        if info.get("scripts"):
            details.append(f"{info['scripts']} scripts")
        if details:
            print("Info: " + ", ".join(details))

    if errors:
        print("\nErrors:")
        for error in errors:
            print(f"  - {error}")
    if warnings:
        print("\nWarnings:")
        for warning in warnings:
            print(f"  - {warning}")
    if not errors and not warnings:
        print("No issues found.")


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Validate an Agent Skill directory against the portable specification.",
        epilog=(
            "Examples:\n"
            "  python3 scripts/validate_skill.py ~/.agents/skills/my-skill\n"
            "  python3 scripts/validate_skill.py ./my-skill --json\n"
            "  python3 scripts/validate_skill.py ./my-skill --strict"
        ),
        formatter_class=argparse.RawDescriptionHelpFormatter,
    )
    parser.add_argument("skill_dir", type=Path, help="path to the skill directory")
    parser.add_argument(
        "--json",
        action="store_true",
        help="print a machine-readable JSON report",
    )
    parser.add_argument(
        "--strict",
        action="store_true",
        help="treat warnings as failures",
    )
    args = parser.parse_args(argv)

    result = validate(args.skill_dir.expanduser(), strict=args.strict)

    if args.json:
        print(json.dumps(result, indent=2, ensure_ascii=False))
    else:
        print_human(result)

    return 0 if result["ok"] else 1


if __name__ == "__main__":
    sys.exit(main())
